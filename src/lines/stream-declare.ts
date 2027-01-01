import { existsSync } from 'node:fs'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'
import { mutateProjectManifestSafe } from '../manifest-file'
import { DEFAULT_MILESTONE_TIMEOUT_MS, firstLine, runWorkflowCli, seconds } from './run-workflow-cli'

/**
 * What a stream line needs besides its branch (#1437, FR-LINES-006): the label its tickets carry on the forge, and its entry in
 * `workflow.lines.streams` of the manifest. `base-branch` matches the labels of a ticket against that entry, so a stream whose
 * branch exists and whose entry does not has no ticket routed to it.
 *
 * The manifest is written, never committed: the entry is a change of the project that goes through a pull request like any other
 * (the command says which). It is written through the same locked, safely-opened path as every other manifest mutation of the CLI,
 * and re-checked inside the lock, so that two runs cannot both add it.
 */

export type StreamDeclareState = 'declared' | 'already' | 'failed'

export interface StreamDeclareResult {
  state: StreamDeclareState
  /** Why it failed, as one line; `null` otherwise. */
  message: string | null
}

/** Thrown inside the lock when there is nothing to write, so that the manifest is not re-serialised for nothing. */
class NothingToWrite extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Adds `{ name, label }` to `workflow.lines.streams` of the manifest at `projectRoot`, unless the stream is declared with that very
 * label (`already`: the file is left untouched, byte for byte). A declaration with another label, or a `streams` that is not a list,
 * is a `failed` that changes nothing: the planner refused the first before it got here, and the second is the project's to repair.
 * The other keys of the manifest, and the entries it holds (even invalid ones), are kept as they are.
 */
export async function declareStream(projectRoot: string, name: string, label: string): Promise<StreamDeclareResult> {
  try {
    await mutateProjectManifestSafe(projectRoot, (manifest) => {
      const root = manifest as unknown as Record<string, unknown>
      const workflow = root.workflow === undefined ? {} : root.workflow
      if (!isRecord(workflow)) throw new Error('workflow in .saasfoundry.json is not an object')
      const lines = workflow.lines === undefined ? {} : workflow.lines
      if (!isRecord(lines)) throw new Error('workflow.lines in .saasfoundry.json is not an object')
      const streams = lines.streams === undefined ? [] : lines.streams
      if (!Array.isArray(streams)) throw new Error('workflow.lines.streams in .saasfoundry.json is not a list')

      const declared = streams.find((entry) => isRecord(entry) && entry.name === name)
      if (declared !== undefined) {
        const found = (declared as Record<string, unknown>).label
        if (found === label) throw new NothingToWrite()
        throw new Error(`the stream "${name}" is already declared with the label ${JSON.stringify(found)}`)
      }

      root.workflow = { ...workflow, lines: { ...lines, streams: [...streams, { name, label }] } }
    })
    return { state: 'declared', message: null }
  } catch (error) {
    if (error instanceof NothingToWrite) return { state: 'already', message: null }
    return { state: 'failed', message: firstLine(error instanceof Error ? error.message : String(error)) || 'the manifest could not be written' }
  }
}

export type StreamUndeclareState = 'removed' | 'absent' | 'failed'

export interface StreamUndeclareResult {
  state: StreamUndeclareState
  /** Why it failed, as one line; `null` otherwise. */
  message: string | null
}

/**
 * Removes the stream `name` from `workflow.lines.streams` of the manifest at `projectRoot` (`line land --stream`, #1440): once its branch is gone, an entry that is
 * left makes `line list` report a missing stream branch for good. The mirror of `declareStream`, with the same guarantees: the file is written through the locked,
 * safely-opened path, re-checked inside the lock, left byte for byte when there is nothing to remove (`absent`), and never committed. The other entries, and the
 * other keys of the manifest, are kept as they are.
 */
export async function undeclareStream(projectRoot: string, name: string): Promise<StreamUndeclareResult> {
  try {
    await mutateProjectManifestSafe(projectRoot, (manifest) => {
      const root = manifest as unknown as Record<string, unknown>
      const workflow = root.workflow
      if (!isRecord(workflow)) throw new NothingToWrite()
      const lines = workflow.lines
      if (!isRecord(lines)) throw new NothingToWrite()
      const streams = lines.streams
      if (!Array.isArray(streams)) throw new NothingToWrite()
      const kept = streams.filter((entry) => !(isRecord(entry) && entry.name === name))
      if (kept.length === streams.length) throw new NothingToWrite()
      root.workflow = { ...workflow, lines: { ...lines, streams: kept } }
    })
    return { state: 'removed', message: null }
  } catch (error) {
    if (error instanceof NothingToWrite) return { state: 'absent', message: null }
    return { state: 'failed', message: firstLine(error instanceof Error ? error.message : String(error)) || 'the manifest could not be written' }
  }
}

export type StreamLabelState = 'created' | 'already' | 'skipped' | 'failed'

export interface StreamLabelResult {
  state: StreamLabelState
  /** Why it was skipped or failed, as one line; `null` otherwise. */
  message: string | null
}

export interface EnsureLabelOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** The description of the label a stream creates. */
export const streamLabelDescription = (name: string): string => `Tickets of the ${name} stream`

/**
 * Makes sure the label exists on the forge, through the ticket tool of the project: `workflow-cli.sh label ensure <label>`. The tool
 * answers one word, `created` or `already`. A tool that cannot create labels exits 2: that is `skipped`, a warning and never a
 * refusal, because the stream line itself does not depend on it. Anything else (no permission, no network, an answer that is
 * not the contract) is `failed`: the label is not there, and the command says so.
 */
export async function ensureStreamLabel(projectRoot: string, name: string, label: string, options: EnsureLabelOptions = {}): Promise<StreamLabelResult> {
  const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  const timeoutMs = options.timeoutMs ?? DEFAULT_MILESTONE_TIMEOUT_MS
  if (!existsSync(script)) {
    return { state: 'skipped', message: `no workflow skill in this project (${WORKFLOW_SKILL_DIR}/workflow-cli.sh is missing), so the label was not created` }
  }
  const outcome = await runWorkflowCli(script, ['label', 'ensure', label, '--description', streamLabelDescription(name)], {
    cwd: projectRoot,
    env: options.env ?? process.env,
    timeoutMs,
    what: 'the label answer'
  })
  if (outcome.kind === 'timeout') return { state: 'failed', message: `the ticket tool did not answer within ${seconds(timeoutMs)}` }
  if (outcome.kind === 'error') return { state: 'failed', message: firstLine(outcome.message) }
  if (outcome.code === 0) {
    const answer = firstLine(outcome.stdout)
    if (answer === 'created' || answer === 'already') return { state: answer, message: null }
    return { state: 'failed', message: `the ticket tool answered ${JSON.stringify(answer.slice(0, 80))} where created or already was expected` }
  }
  const detail = firstLine(outcome.stderr) || `the call exited with status ${outcome.code ?? 'unknown'}`
  // exit 2 is "the CLI said no on purpose" (.claude/docs/exit-codes.md): the ticket tool cannot create labels
  if (outcome.code === 2) return { state: 'skipped', message: detail }
  return { state: 'failed', message: detail }
}
