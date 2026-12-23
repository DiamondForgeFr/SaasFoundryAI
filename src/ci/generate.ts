import {
  applyDefinitions,
  existingWorkflowReach,
  needsGeneration,
  outcomeLines,
  planDefinitions,
  planDefinitionsAsked,
  planLines,
  pullRequestBranches,
  reachLines,
  workflowTargets,
  type TargetOutcome
} from './definitions'
import { contextOf, type RepositoryFacts } from './repo-context'
import { CiPlacementError, readProjectManifest } from './placement-record'
import { WORKFLOW_KINDS, hasRunnerCommitment, isGithubOnly, placeText, requiredCheckWarnings, type WorkflowRefusal } from './workflow-plan'

/**
 * `sf ci generate` (#1419, FR-CIP-005): writes the CI definitions of the project from its placement, and says what it did. The logic is here,
 * with the output and the reading of the repository injected, so that a spec drives every path; `src/commands/ci.ts` wires them to the process.
 *
 * It refuses (exit 2, nothing written) while the placement does not hold: a value of `ci` that is not usable, a recorded placement that a
 * constraint refuses now (`sf ci placement` reports it as a `state` issue), a kind no resource can take, a lent machine a fork could reach.
 * It never overwrites a workflow that was edited by hand: the new version goes to a `.saasfoundry.new` sidecar and is reported.
 */

export interface GenerateOptions {
  dryRun?: boolean
  json?: boolean
}

export interface GenerateDeps {
  out(text: string): void
  /** What is read about the repository and this computer (the visibility comes from GitHub). Absent: nothing is read. */
  readFacts?(): Promise<RepositoryFacts>
  /**
   * The names of the checks the given branches require on GitHub (their rulesets and their branch protection), or `undefined` when GitHub could not be asked.
   * Asked only when a runner commits to something (#1423): the workflow then holds back a heavy job, which GitHub counts as a success when the check is required.
   * Absent: nothing is read, and the warning of the required checks is not made.
   */
  readRequiredChecks?(branches: readonly string[]): Promise<string[] | undefined>
}

const DEFINITIONS_VERSION = 1

function refusalLines(refusals: readonly WorkflowRefusal[]): string[] {
  return refusals.flatMap((refusal) => [`  ${refusal.path}: ${refusal.issue}`, `    ${refusal.remediation}`])
}

/** `sf ci generate`: render the definitions, write them (unless `--dry-run`), report. A refusal throws a `CiPlacementError` (exit 2) after it is shown. */
export async function generateCiDefinitions(params: { root: string; options: GenerateOptions }, deps: GenerateDeps): Promise<TargetOutcome[]> {
  const { root, options } = params
  const manifest = await readProjectManifest(root)
  const context = contextOf(deps.readFacts === undefined ? undefined : await deps.readFacts())
  const planning = planDefinitions(manifest, root, context)

  if (!planning.ok) {
    // nothing is changed, so a workflow that was generated onto a lent machine keeps running there: the developer is told whether it does
    const reach = await existingWorkflowReach(root, manifest)
    if (options.json) deps.out(JSON.stringify({ definitionsVersion: DEFINITIONS_VERSION, written: false, refused: true, refusals: planning.refusals, workflows: reach }, null, 2))
    else deps.out(['The CI definitions cannot be generated from the placement as it stands:', ...refusalLines(planning.refusals), ...(reach.length > 0 ? ['', ...reachLines(reach)] : [])].join('\n'))
    throw new CiPlacementError(
      'not generated: the placement does not hold, so no definition was written.',
      2,
      'Fix what is listed above (sf ci placement shows the placement), then run sf ci generate again.'
    )
  }

  const targets = workflowTargets(manifest)
  const outcomes = await applyDefinitions({ root, manifest, plan: planning.plan, dryRun: options.dryRun })
  // a heavy job that a commitment holds back is skipped, and GitHub counts a skipped required check as a success: the branches are asked what they require (a warning, never a refusal)
  const warnings = [
    ...planning.warnings,
    ...(hasRunnerCommitment(planning.plan) && targets.length > 0 && deps.readRequiredChecks !== undefined
      ? requiredCheckWarnings(planning.plan, await deps.readRequiredChecks(pullRequestBranches(manifest)))
      : [])
  ]

  if (options.json) {
    deps.out(
      JSON.stringify(
        {
          definitionsVersion: DEFINITIONS_VERSION,
          written: !options.dryRun && outcomes.some((outcome) => outcome.state === 'written'),
          dryRun: options.dryRun === true,
          places: Object.fromEntries(WORKFLOW_KINDS.map((kind) => [kind, placeText(planning.plan.places[kind])])),
          localStatuses: planning.plan.localStatuses,
          files: outcomes,
          warnings
        },
        null,
        2
      )
    )
    return outcomes
  }

  const lines = ['CI definitions, from the placement (what the GitHub workflow runs):', ...planLines(planning.plan)]
  if (planning.plan.localStatuses.length > 0) lines.push(`GitHub waits for these commit statuses on the pull request: ${planning.plan.localStatuses.join(', ')}`)
  lines.push('')
  if (targets.length === 0) lines.push('This project has no generated GitHub workflow (no technical stack), so there is nothing to generate.')
  else lines.push(...outcomeLines(outcomes))
  for (const warning of warnings) lines.push('', `Warning: ${warning}`)
  deps.out(lines.join('\n'))
  return outcomes
}

/** Where the definitions stand against the placement, for the command that just changed the placement. Reads only. */
export interface DefinitionsStatus {
  state: 'none' | 'current' | 'outdated' | 'refused'
  /** What to tell the developer. Empty when there is nothing to do. */
  lines: string[]
  /** The placement puts work off GitHub-hosted runners, so the workflow is one the placement shapes (`outdated` and `current` only). */
  placed?: boolean
}

/**
 * Whether the generated workflow still matches the placement the manifest records now: what `sf ci policy set` says after it writes the policy,
 * and `sf workflow set-local-ci` after it records the statuses the workflow waits for. It writes nothing, and asks nothing of GitHub unless
 * `readFacts` is given and the placement puts work off GitHub-hosted runners (`planDefinitionsAsked`).
 */
export async function definitionsStatus(params: { root: string }, deps: Pick<GenerateDeps, 'readFacts'> = {}): Promise<DefinitionsStatus> {
  const manifest = await readProjectManifest(params.root)
  if (workflowTargets(manifest).length === 0) return { state: 'none', lines: [] }
  const planning = await planDefinitionsAsked(manifest, params.root, deps.readFacts)
  if (!planning.ok)
    return {
      state: 'refused',
      lines: [`The CI definitions cannot follow this placement yet: ${planning.refusals[0].issue} Run sf ci generate to see everything that stops them.`]
    }
  const placed = !isGithubOnly(planning.plan)
  const outcomes = await applyDefinitions({ root: params.root, manifest, plan: planning.plan, dryRun: true })
  if (!needsGeneration(outcomes)) return { state: 'current', lines: [], placed }
  return {
    state: 'outdated',
    lines: ['The CI definitions follow the placement: run sf ci generate to update the GitHub workflow (sf ci generate --dry-run shows what changes first).'],
    placed
  }
}
