import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'

/**
 * The milestones of the forge, the way the line resolver reads them (#1433, FR-LINES-002).
 *
 * The resolver never sees GitHub: it asks a `MilestoneSource`, and the source of a project asks its ticket tool through the
 * adapter contract, `workflow-cli.sh milestone list --state all --json`. The contract is one JSON array of
 * `{ id, title, state, dueOn }`: `id` is opaque (the tool's own identifier, as a string), `state` is `open` or `closed`,
 * `dueOn` is the UTC date `YYYY-MM-DD` or `null`. GitHub projects its milestones onto it; a Jira adapter maps the versions
 * of its project onto the same four fields.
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

export type MilestoneRead = { ok: true; milestones: Milestone[] } | { ok: false; reason: MilestoneUnavailable; detail: string }

export interface MilestoneSource {
  list(): Promise<MilestoneRead>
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
  /** The call asks the forge, so it is bounded but not as short as a local probe. */
  timeoutMs?: number
}

const CLI_DEFAULT_TIMEOUT_MS = 120_000

const firstLine = (text: string): string =>
  text
    .trim()
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? ''

/**
 * The source of a project: `workflow-cli.sh milestone list --state all --json`, run from the project root. A project with no
 * workflow skill, or whose ticket tool has no milestone projection (the CLI refuses with exit 2), is `unsupported`; any other
 * failure, and an answer that is not the contract, is `failed`.
 */
export function workflowCliMilestoneSource(projectRoot: string, options: WorkflowCliSourceOptions = {}): MilestoneSource {
  const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  return {
    list: () =>
      new Promise<MilestoneRead>((resolve) => {
        if (!existsSync(script)) {
          resolve({ ok: false, reason: 'unsupported', detail: `no workflow skill in this project (${WORKFLOW_SKILL_DIR}/workflow-cli.sh is missing)` })
          return
        }
        execFile(
          'bash',
          [script, 'milestone', 'list', '--state', 'all', '--json'],
          { cwd: projectRoot, env: options.env ?? process.env, encoding: 'utf8', timeout: options.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error === null) {
              const parsed = parseMilestones(stdout)
              resolve(parsed.ok ? parsed : { ok: false, reason: 'failed', detail: parsed.detail })
              return
            }
            const detail = firstLine(stderr) || (error.killed ? 'the call timed out' : firstLine(error.message))
            // exit 2 is "the CLI said no on purpose" (.claude/docs/exit-codes.md): the ticket tool has no milestones to list
            resolve({ ok: false, reason: error.code === 2 ? 'unsupported' : 'failed', detail })
          }
        )
      })
  }
}
