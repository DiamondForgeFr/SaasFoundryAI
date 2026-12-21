import { existsSync } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow, type ImpactValidationProfile } from '../builders/impact-validation'
import { resolveLocalCiGate } from '../local-ci-gate'
import { mutateProjectManifestSafe } from '../manifest-file'
import { writeMigratedFile } from '../migrations/module/conflict'
import type { SaaSFoundryManifest } from '../types'
import { hashFileContent } from '../utils'
import { isObject } from './config-issue'
import type { PlacementContext } from './constraints'
import { CI_KIND_LABELS } from './kinds'
import { readCiPlacement, type CiPlacementReading } from './placement'
import { CiPlacementError } from './placement-record'
import { localPlatformOf, readVisibility } from './repo-context'
import { isGithubOnly, planCiWorkflow, placeText, WORKFLOW_KINDS, type CiWorkflowPlan, type WorkflowPlanResult, type WorkflowRefusal } from './workflow-plan'

/**
 * The CI definitions of a project, generated from its placement (#1419, FR-CIP-005). The definition this release generates is the GitHub
 * workflow of the harness (`.github/workflows/test.yml`): it carries only the validation that the placement puts on GitHub, so a job is in
 * exactly one place. `.molten/project.json` stays the developer's: generation reads it (the commit statuses the workflow waits for when the
 * pull-request-ready check is on this computer) and never writes it.
 *
 * Generation reads the placement the way every other reader does (`readCiPlacement`, what `sf ci placement --json` prints) and **refuses while
 * the placement does not hold** (`planCiWorkflow`). The files it writes go through the conflict-aware writer: a workflow the developer edited is
 * never overwritten, the change lands in a `.saasfoundry.new` sidecar beside it and is reported.
 */

/** Where a generated workflow lives in a project, and the profile it is rendered for. */
export interface WorkflowTarget {
  path: string
  profile: ImpactValidationProfile
}

/** The GitHub workflows `sf new` generates for a manifest: the root one of a monorepo, the one of each repository of a multirepo, none for a project with no stack. */
export function workflowTargets(manifest: unknown): WorkflowTarget[] {
  if (!isObject(manifest) || typeof manifest.projectName !== 'string') return []
  const file = '.github/workflows/test.yml'
  if (manifest.structure === 'monorepo') return [{ path: file, profile: 'monorepo' }]
  if (manifest.structure === 'multirepo')
    return [
      { path: `apps/${manifest.projectName}-api/${file}`, profile: 'api' },
      { path: `apps/${manifest.projectName}-web/${file}`, profile: 'web' }
    ]
  return []
}

/** The branches the workflow is rendered for, from the manifest (the same inputs the builders use). */
function branchesOf(manifest: Record<string, unknown>): { mainBranch: string; workingBranch?: string; workflow?: unknown } {
  const workflow = manifest.workflow
  const workingBranch = isObject(workflow) && typeof workflow.workingBranch === 'string' && workflow.workingBranch !== '' ? workflow.workingBranch : undefined
  return { mainBranch: typeof manifest.mainBranch === 'string' && manifest.mainBranch !== '' ? manifest.mainBranch : 'main', ...(workingBranch !== undefined ? { workingBranch } : {}), workflow }
}

export type DefinitionsPlanning = { ok: true; reading: CiPlacementReading; plan: CiWorkflowPlan; warnings: string[] } | { ok: false; refusals: WorkflowRefusal[] }

/**
 * The plan of the definitions for a manifest, or why there is none. `context` is what the constraints read (the visibility of the repository, the
 * platform of this computer); the local CI statuses the workflow waits for are the ones the gate resolves for the project at `root`.
 */
export function planDefinitions(manifest: unknown, root: string, context: PlacementContext): DefinitionsPlanning {
  const reading = readCiPlacement(manifest, { context })
  const result: WorkflowPlanResult = planCiWorkflow({ reading, context, localGate: resolveLocalCiGate(root, isObject(manifest) ? (manifest as unknown as SaaSFoundryManifest) : null) })
  return result.ok ? { ok: true, reading, plan: result.plan, warnings: result.warnings } : result
}

/** What `sf ci generate` did to one workflow file. `would-*` is what a dry run says it would do. */
export type TargetState = 'unchanged' | 'written' | 'sidecar' | 'would-write' | 'would-sidecar' | 'missing' | 'refused'

export interface TargetOutcome {
  path: string
  state: TargetState
  /** The sidecar the change is in, when it is. */
  sidecar?: string
  /** Why the file was left alone (`refused`, `missing`). */
  note?: string
}

/**
 * Generate the workflow of each target for a plan. A file that does not exist is left alone (`sf update` restores it); one that resolves outside
 * the project is refused; one that was edited by hand (or that the manifest never tracked) is never overwritten: the new version goes to a
 * sidecar. A file that is as the plan renders it is not touched. Written in place, its new hash becomes the baseline of `sf update`.
 */
export async function applyDefinitions(params: { root: string; manifest: unknown; plan: CiWorkflowPlan; dryRun?: boolean }): Promise<TargetOutcome[]> {
  const { root, manifest, plan, dryRun = false } = params
  if (!isObject(manifest)) return []
  const template = await readValidationWorkflowTemplate()
  const branches = branchesOf(manifest)
  const tracked = isObject(manifest.fileHashes) ? (manifest.fileHashes as Record<string, string>) : {}
  const rootReal = await realpath(root)
  const outcomes: TargetOutcome[] = []

  for (const target of workflowTargets(manifest)) {
    const full = join(root, target.path)
    if (!existsSync(full)) {
      outcomes.push({ path: target.path, state: 'missing', note: 'the file is not there: run sf update to restore it, then generate again' })
      continue
    }
    const real = await realpath(full)
    if (!real.startsWith(rootReal + sep)) {
      outcomes.push({ path: target.path, state: 'refused', note: 'the file resolves outside the project (a link)' })
      continue
    }
    const desired = renderValidationWorkflow(template, { profile: target.profile, ...branches, plan })
    const current = await readFile(full, 'utf8')
    if (current === desired) {
      outcomes.push({ path: target.path, state: 'unchanged' })
      continue
    }
    // Edited by hand, or never tracked by the manifest: nobody can say the file is the harness's to replace, so the change goes beside it.
    const edited = tracked[target.path] === undefined || hashFileContent(current) !== tracked[target.path]
    if (dryRun) {
      outcomes.push({ path: target.path, state: edited ? 'would-sidecar' : 'would-write', ...(edited ? { sidecar: `${target.path}.saasfoundry.new` } : {}) })
      continue
    }
    // the writer decides by the recorded hash: an untracked file is given one no content has, so that it falls to the sidecar like an edited one
    const hashes = { ...tracked, [target.path]: edited && tracked[target.path] === undefined ? 'untracked' : tracked[target.path] }
    const written = await writeMigratedFile(root, target.path, desired, { fileHashes: hashes } as unknown as SaaSFoundryManifest)
    if (written === 'sidecar') {
      outcomes.push({ path: target.path, state: 'sidecar', sidecar: `${target.path}.saasfoundry.new` })
      continue
    }
    await recordHash(root, target.path, hashFileContent(desired))
    outcomes.push({ path: target.path, state: 'written' })
  }
  return outcomes
}

/** The hash a file of the manifest is tracked under, set to what was just written, so that `sf update` sees no edit where there is none. */
async function recordHash(root: string, path: string, hash: string): Promise<void> {
  try {
    await mutateProjectManifestSafe(root, (manifest) => ({ ...manifest, fileHashes: { ...manifest.fileHashes, [path]: hash } }))
  } catch (error) {
    throw new CiPlacementError(
      `${path} was written, but .saasfoundry.json could not record its hash (${(error as Error).message}).`,
      1,
      'Run sf update to see the file as a template update, or restore the manifest and run sf ci generate again.'
    )
  }
}

/** The places of a plan, one line per kind the workflow serves. */
export function planLines(plan: CiWorkflowPlan): string[] {
  const width = Math.max(...WORKFLOW_KINDS.map((kind) => CI_KIND_LABELS[kind].length))
  return WORKFLOW_KINDS.map((kind) => `  ${CI_KIND_LABELS[kind].padEnd(width)}  ${placeText(plan.places[kind])}`)
}

const STATE_TEXT: Record<TargetState, string> = {
  unchanged: 'already as the placement renders it',
  written: 'written',
  sidecar: 'edited by hand: not overwritten',
  'would-write': 'would be written',
  'would-sidecar': 'edited by hand: would not be overwritten',
  missing: 'not generated',
  refused: 'left alone'
}

/** What happened to each file, one line per file, and the instruction a sidecar needs. */
export function outcomeLines(outcomes: readonly TargetOutcome[]): string[] {
  const lines: string[] = []
  for (const outcome of outcomes) {
    lines.push(`${outcome.path}: ${STATE_TEXT[outcome.state]}${outcome.note ? ` (${outcome.note})` : ''}`)
    if (outcome.sidecar !== undefined) lines.push(`  The version the placement renders is in ${outcome.sidecar}: compare it with ${outcome.path}, carry over what you need, then delete the sidecar.`)
  }
  return lines
}

/** Whether the definitions need the developer to do something: a file would change or was set aside, or the plan cannot be made. */
export function needsGeneration(outcomes: readonly TargetOutcome[]): boolean {
  return outcomes.some((outcome) => outcome.state === 'would-write' || outcome.state === 'would-sidecar' || outcome.state === 'sidecar')
}

/**
 * The workflow of each target rendered into a project that is being regenerated (`sf update` renders the harness into a temporary folder, then
 * compares it with the project). With no plan it leaves the legacy render the builders wrote; a plan that cannot be made falls back to that
 * render too: a refusal never turns the validation off and never points it at a lent machine.
 *
 * The visibility of the repository is asked of GitHub only when the plan puts work on a self-hosted runner, so that `sf update` agrees with
 * `sf ci generate` on a public repository (where it refuses a runner) without asking anyone a question otherwise.
 */
export async function renderPlacedWorkflows(params: { projectRoot: string; manifest: unknown; liveRoot: string }): Promise<void> {
  const { projectRoot, manifest, liveRoot } = params
  const targets = workflowTargets(manifest)
  if (targets.length === 0) return
  const localPlatform = localPlatformOf()
  const base: PlacementContext = localPlatform === undefined ? {} : { localPlatform }
  let planning = planDefinitions(manifest, liveRoot, base)
  if (planning.ok && usesRunner(planning.plan)) {
    const visibility = await readVisibility(liveRoot)
    if (visibility !== undefined) planning = planDefinitions(manifest, liveRoot, { ...base, visibility })
  }
  // nothing placed off GitHub-hosted runners, or a plan that cannot be made: the builders' render stays
  if (!planning.ok || isGithubOnly(planning.plan)) return
  const template = await readValidationWorkflowTemplate()
  const branches = branchesOf(manifest as Record<string, unknown>)
  for (const target of targets) {
    const full = join(projectRoot, target.path)
    if (!existsSync(full)) continue
    await writeFile(full, renderValidationWorkflow(template, { profile: target.profile, ...branches, plan: planning.plan }))
  }
}

/** Whether a plan puts any kind of work on a self-hosted runner. */
function usesRunner(plan: CiWorkflowPlan): boolean {
  return WORKFLOW_KINDS.some((kind) => plan.places[kind].type === 'runner')
}
