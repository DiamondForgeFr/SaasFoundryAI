import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'

/**
 * The milestones of the forge, the way the line resolver reads them (#1433, FR-LINES-002).
 *
 * The resolver never sees GitHub: it asks a `MilestoneSource`, and the source of a project asks its ticket tool through the
 * adapter contract, `workflow-cli.sh milestone list --state <open|closed|all> --json`. The contract is one JSON array of
 * `{ id, title, state, dueOn }`: `id` is opaque (the tool's own identifier, as a string), `state` is `open` or `closed`,
 * `dueOn` is the UTC date `YYYY-MM-DD` or `null`. GitHub projects its milestones onto it; a Jira adapter maps the versions
 * of its project onto the same four fields.
 *
 * The open milestones are asked first, and the closed ones only when a branch names a version that has no open milestone: the
 * closed list of a long-lived repository is the long one.
 */
export interface Milestone {
  id: string
  title: string
  state: 'open' | 'closed'
  dueOn: string | null
}

/** Why the milestones could not be read: not asked for (`offline`), not offered by the ticket tool (`unsupported`), or tried and failed (`failed`). */
export const MILESTONE_UNAVAILABLE = ['offline', 'unsupported', 'failed'] as const
export type MilestoneUnavailable = (typeof MILESTONE_UNAVAILABLE)[number]

/** `--state` of `milestone list`. */
export const MILESTONE_STATES = ['open', 'closed', 'all'] as const
export type MilestoneState = (typeof MILESTONE_STATES)[number]

export type MilestoneRead =
  | { ok: true; milestones: Milestone[] }
  /** `remediation` is what to do when the source knows better than the generic advice of its `reason`. */
  | { ok: false; reason: MilestoneUnavailable; detail: string; remediation?: string }

export interface MilestoneSource {
  list(state: MilestoneState): Promise<MilestoneRead>
}

/** A source that answers `offline` without asking anything: what `--no-network` reads. */
export const offlineMilestoneSource: MilestoneSource = {
  list: async () => ({ ok: false, reason: 'offline', detail: '--no-network was given' })
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const DUE_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The milestones in the output of `milestone list --json`, or what is wrong with it. The contract is strict on purpose:
 * an adapter that answers something else (a different date format, a missing state) would otherwise be read as a
 * repository with no release in flight.
 */
export function parseMilestones(output: string): { ok: true; milestones: Milestone[] } | { ok: false; detail: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the milestone list is not JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: 'the milestone list is not a JSON array' }
  const milestones: Milestone[] = []
  for (const [index, entry] of parsed.entries()) {
    const at = `milestone ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { id, title, state, dueOn } = entry
    if (typeof id !== 'string' || id === '') return { ok: false, detail: `${at} has no id (a non-empty string)` }
    if (typeof title !== 'string' || title === '') return { ok: false, detail: `${at} has no title` }
    if (state !== 'open' && state !== 'closed') return { ok: false, detail: `${at} (${title}) has state ${JSON.stringify(state)}, not "open" or "closed"` }
    if (dueOn !== null && !(typeof dueOn === 'string' && DUE_DATE.test(dueOn))) return { ok: false, detail: `${at} (${title}) has dueOn ${JSON.stringify(dueOn)}, not a YYYY-MM-DD date or null` }
    milestones.push({ id, title, state, dueOn })
  }
  return { ok: true, milestones }
}

export interface WorkflowCliSourceOptions {
  /** The environment of the call; the process's own by default. */
  env?: NodeJS.ProcessEnv
  /** Each call asks the forge, so it is bounded: `DEFAULT_MILESTONE_TIMEOUT_MS` by default. */
  timeoutMs?: number
}

/** A call that has not answered after this long is `failed`: a command a tool polls cannot wait for a forge that does not answer. */
export const DEFAULT_MILESTONE_TIMEOUT_MS = 15_000

const MAX_OUTPUT = 16 * 1024 * 1024
const MAX_STDERR = 64 * 1024

const firstLine = (text: string): string =>
  text
    .trim()
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? ''

type Outcome = { kind: 'exit'; code: number | null; stdout: string; stderr: string } | { kind: 'timeout' } | { kind: 'error'; message: string }

/**
 * Runs the script in a process group of its own and kills the whole group on timeout. `workflow-cli.sh` runs the adapter,
 * which runs `gh`: killing the shell alone would leave them holding the pipes, and the call would wait for them all the same.
 */
function run(script: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('bash', [script, ...args], { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      return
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
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT) {
        kill()
        finish({ kind: 'error', message: 'the milestone list is larger than 16 MiB' })
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR) stderr += chunk
    })
    child.on('error', (error) => finish({ kind: 'error', message: error.message }))
    child.on('close', (code) => finish({ kind: 'exit', code, stdout, stderr }))
  })
}

/** What an adapter that predates `milestone list --json` says: the flag is unknown to it. */
const isUnknownJsonFlag = (stderr: string): boolean => /unknown (?:flag|option)/i.test(stderr) && /--json\b/.test(stderr)

const seconds = (ms: number): string => `${Number((ms / 1000).toFixed(1))} s`

/**
 * The source of a project: `workflow-cli.sh milestone list --state <state> --json`, run from the project root and bounded by
 * `timeoutMs`. A project with no workflow skill, a ticket tool whose CLI refuses with exit 2 (it has no milestones), and an
 * adapter that does not know `--json` (the skills of the project predate this command) are `unsupported`; any other failure,
 * a timeout and an answer that is not the contract are `failed`.
 */
export function workflowCliMilestoneSource(projectRoot: string, options: WorkflowCliSourceOptions = {}): MilestoneSource {
  const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  const timeoutMs = options.timeoutMs ?? DEFAULT_MILESTONE_TIMEOUT_MS
  return {
    list: async (state) => {
      if (!existsSync(script)) {
        return { ok: false, reason: 'unsupported', detail: `no workflow skill in this project (${WORKFLOW_SKILL_DIR}/workflow-cli.sh is missing)` }
      }
      const outcome = await run(script, ['milestone', 'list', '--state', state, '--json'], { cwd: projectRoot, env: options.env ?? process.env, timeoutMs })
      if (outcome.kind === 'timeout') {
        return {
          ok: false,
          reason: 'failed',
          detail: `the call did not answer within ${seconds(timeoutMs)}`,
          remediation: 'Run the command again, or give the ticket tool more time with --timeout <seconds>.'
        }
      }
      if (outcome.kind === 'error') return { ok: false, reason: 'failed', detail: firstLine(outcome.message) }
      if (outcome.code === 0) {
        const parsed = parseMilestones(outcome.stdout)
        return parsed.ok ? parsed : { ok: false, reason: 'failed', detail: parsed.detail }
      }
      const detail = firstLine(outcome.stderr) || `the call exited with status ${outcome.code ?? 'unknown'}`
      if (isUnknownJsonFlag(outcome.stderr)) {
        return {
          ok: false,
          reason: 'unsupported',
          detail: `the ticket tool adapter of this project does not know "milestone list --json" (${detail})`,
          remediation: 'Run `sf update` to bring the skills of the project up to date, then run the command again.'
        }
      }
      // exit 2 is "the CLI said no on purpose" (.claude/docs/exit-codes.md): the ticket tool has no milestones to list
      return { ok: false, reason: outcome.code === 2 ? 'unsupported' : 'failed', detail }
    }
  }
}
