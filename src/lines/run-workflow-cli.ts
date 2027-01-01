import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

/**
 * How the lines call the workflow CLI of the project (#1433, #1436): one script run in a process group of its own, bounded in
 * time and in size. The milestone list and the open tickets of a milestone are two reads of the same adapter, so they share it.
 */

/** A call that has not answered after this long is `failed`: a command a tool polls cannot wait for a forge that does not answer. */
export const DEFAULT_MILESTONE_TIMEOUT_MS = 15_000

const MAX_OUTPUT = 16 * 1024 * 1024
const MAX_STDERR = 64 * 1024

export const firstLine = (text: string): string =>
  text
    .trim()
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? ''

export const seconds = (ms: number): string => `${Number((ms / 1000).toFixed(1))} s`

export type Outcome = { kind: 'exit'; code: number | null; stdout: string; stderr: string } | { kind: 'timeout' } | { kind: 'error'; message: string }

/**
 * The whole line in which `workflow-cli.sh` says that the adapter of the project does not declare milestones. Every release since 1.0.0
 * prints it with these words (1.0.0 to 1.4.0 in colour, even into a pipe), so the skills of a project that was not updated are read too.
 */
export const NO_MILESTONES_REFUSAL = /^The '.+' adapter does not implement milestones yet\.$/

export type UnansweredRead = { ok: false; reason: 'unsupported' | 'failed'; detail: string; remediation?: string }

/**
 * What a call that did not exit 0 means (#1619). Exit 2 is "the CLI said no on purpose" (.claude/docs/exit-codes.md), and it has two causes:
 * the ticket tool does not have what was asked, which `cannot` recognises (`unsupported`), or the tool cannot be read: a declaration that is no
 * contract, an adapter that refuses, a script bash cannot parse. The exit code is the same, so the sentence decides, and only that way round:
 * whatever is not recognised is `failed`, and a gate that reads it refuses.
 */
export function unansweredRead(outcome: { code: number | null; stderr: string }, cannot: RegExp): UnansweredRead {
  const stderr = stripVTControlCharacters(outcome.stderr)
  const detail = firstLine(stderr) || `the call exited with status ${outcome.code ?? 'unknown'}`
  if (outcome.code !== 2) return { ok: false, reason: 'failed', detail }
  const refusal = stderr.split('\n').find((line) => cannot.test(line.trim()))
  if (refusal !== undefined) return { ok: false, reason: 'unsupported', detail: refusal.trim() }
  return {
    ok: false,
    reason: 'failed',
    detail,
    remediation: 'Fix what the detail above names: `sf status` checks the ticket tool of the project, and `sf update` refreshes its skills. Then run the command again.'
  }
}

export interface RunOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** What the call answers, for the message of an answer that is too large: "the milestone list". */
  what: string
  /** What the script reads on its standard input (a ticket body, a comment); none by default, and then the input is closed. */
  input?: string
  /** Kills the script and what it started when it aborts: a process group of its own gets no Ctrl-C from the terminal. */
  signal?: AbortSignal
  /** Every piece of its stderr as it comes, for a script that takes a minute and says where it is. */
  onStderr?: (chunk: string) => void
  /** The process id of the script once it runs, for a caller that has to signal the script alone, and not what it started. */
  onSpawn?: (pid: number) => void
}

/**
 * Runs the script in a process group of its own and kills the whole group on timeout. `workflow-cli.sh` runs the adapter,
 * which runs `gh`: killing the shell alone would leave them holding the pipes, and the call would wait for them all the same.
 */
export function runWorkflowCli(script: string, args: string[], options: RunOptions): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('bash', [script, ...args], { cwd: options.cwd, env: options.env, detached: true, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      return
    }
    if (child.pid !== undefined) options.onSpawn?.(child.pid)
    if (options.input !== undefined) {
      // a script that exits before it reads its input closes the pipe: that is its answer, not an error of ours
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(options.input)
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const finish = (outcome: Outcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    const timer = setTimeout(() => {
      kill()
      finish({ kind: 'timeout' })
    }, options.timeoutMs)
    options.signal?.addEventListener(
      'abort',
      () => {
        kill()
        finish({ kind: 'error', message: 'interrupted' })
      },
      { once: true }
    )
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT) {
        kill()
        finish({ kind: 'error', message: `${options.what} is larger than 16 MiB` })
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR) stderr += chunk
      if (!settled) options.onStderr?.(chunk)
    })
    child.on('error', (error) => finish({ kind: 'error', message: error.message }))
    child.on('close', (code) => finish({ kind: 'exit', code, stdout, stderr }))
  })
}
