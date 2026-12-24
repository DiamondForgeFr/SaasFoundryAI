import { isDeepStrictEqual } from 'node:util'

import { isObject, orList } from './config-issue'
import type { DefinitionsStatus } from './generate'
import { contextOf, type RepositoryFacts } from './repo-context'
import { nextCiBlock, planFixedPolicy, readCiPlacement, unplacedRemediation } from './placement'
import { CiPlacementError, readProjectManifest, recordCiPolicy } from './placement-record'
import { policyJson, previewLines } from './placement-view'
import { declaredResourceIds } from './resources'

/**
 * `sf ci policy set fixed <resource>` (#1415, FR-CIP-001, AC-2): shows the placement the policy gives and writes it only after the developer
 * validated it. The placement is the developer's choice (UR-CIP-001), so a run that nobody validated writes nothing: with `--yes` (the flag is
 * the validation, and a permission prompt asks for it), or at a prompt where the answer is yes. Without a terminal and without `--yes` the
 * command shows the preview, refuses (exit 2) and says what to do, and so it does for `--json` without `--yes` at a terminal, which never
 * prompts (its output is the preview). The logic is here, with the terminal, the prompt and the output injected, so
 * that a spec drives every path; `src/commands/ci.ts` wires them to the process.
 *
 * **The hard constraints apply (#1416, FR-CIP-002).** The preview shows each kind that a constraint moves, with the constraint as the reason, and
 * the pull requests from a fork that stay on GitHub-hosted runners. The placement written is the resolved one. A kind that no declared resource can
 * take (a release that signs, with no trusted machine of its platform) refuses the write, with or without `--yes` and `--dry-run`: the
 * preview is printed first, then the refusal (exit 2) names the kind and what to declare.
 */

export interface PolicySetOptions {
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface PolicySetDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  err(text: string): void
  /**
   * What is read about the repository and this computer, once the cheap refusals are past (the visibility comes from GitHub, which can take
   * seconds). Absent: nothing is read, and the repository is treated as public for the fork pull requests.
   */
  readFacts?(): Promise<RepositoryFacts>
  /**
   * The installed agent instructions that do not say what the recorded placement does (project-relative paths), asked once the manifest holds it:
   * `sf agents refresh` writes them again (#1418). Absent: nothing is looked at, and nothing is said.
   */
  staleInstructions?(): Promise<string[]>
  /** Where the CI definitions stand against the placement just written, so that the developer is told to generate them (#1419). Absent: nothing is said. */
  definitions?(): Promise<DefinitionsStatus | undefined>
}

export type PolicySetOutcome = 'written' | 'unchanged' | 'previewed' | 'declined'

/**
 * Why the placement cannot be previewed: a part of the block does not hold. Overflow is left out, which this command does not change, and so is
 * what describes where the recorded placement stands against the constraints (a kind no resource can take, a recorded value that is no longer what
 * the policy gives): that is what this command exists to fix. A key the manifest never holds blocks wherever it is, `ci.overflow` included (#1479):
 * the command writes the rest of the block back as recorded, so it would write the key, which may be a secret, back with it.
 */
export function blockingIssues(reading: ReturnType<typeof readCiPlacement>) {
  return reading.issues.filter((issue) => issue.kind === 'key' || (!issue.path.startsWith('ci.overflow') && issue.kind !== 'state'))
}

/**
 * Preview the placement a policy gives and write it when the developer validated it. Returns what happened; an error that is a refusal or a
 * failure is a `CiPlacementError` carrying its exit code (the preview is printed before a refusal, so the developer sees what was refused).
 */
export async function setCiPolicy(params: { root: string; mode: string; resource: string | undefined; options: PolicySetOptions }, deps: PolicySetDeps): Promise<PolicySetOutcome> {
  const { root, mode, resource, options } = params

  if (mode === 'auto') throw new CiPlacementError('auto comes with a later release; fixed is the policy of this release.', 2, 'Run sf ci policy set fixed <resource> instead.')
  if (mode !== 'fixed') throw new CiPlacementError(`the mode is fixed (auto comes with a later release), not ${mode}.`, 2, 'Run sf ci policy set fixed <resource>.')
  if (resource === undefined)
    throw new CiPlacementError('fixed needs the resource every kind of work runs on.', 2, 'Run sf ci policy set fixed <resource>, with github, local or a machine declared in ci.resources.machines.')

  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  // what does not hold is the same whatever is read about the repository, so the cheap refusals come before GitHub is asked
  const early = readCiPlacement(manifest)
  const blocking = blockingIssues(early)
  if (current !== undefined && !isObject(current)) {
    throw new CiPlacementError(
      'ci in .saasfoundry.json is not an object, so no placement can be written beside it.',
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  if (blocking.length > 0) {
    throw new CiPlacementError(
      `the ci block of .saasfoundry.json does not hold, so a placement written beside it could not be trusted: ${blocking.map((issue) => issue.issue).join(' ')}`,
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }

  const declared = declaredResourceIds(early.resources)
  if (!declared.includes(resource)) {
    throw new CiPlacementError(
      `${resource} is not a declared resource (declared: ${declared.join(', ')}).`,
      2,
      `Run sf ci policy set fixed ${orList(declared)}, or declare the machine in ci.resources.machines first.`
    )
  }

  const context = contextOf(deps.readFacts === undefined ? undefined : await deps.readFacts())
  const reading = readCiPlacement(manifest, { context })
  const plan = planFixedPolicy(reading, resource, context)
  if (!plan.ok && plan.reason === 'undeclared') throw new Error('unreachable: the resource is declared') // narrows the plan; the declaration was checked above
  if (!plan.ok) {
    // a kind no declared resource can take: the preview says where the others go and why, then nothing is written, whatever the flags say
    if (options.json)
      deps.out(
        JSON.stringify(
          policyJson({ resource, changes: plan.changes, written: false, refused: true, forkPullRequests: plan.forkPullRequests, unplaced: plan.unplaced.map((placed) => placed.kind) }),
          null,
          2
        )
      )
    else deps.out(previewLines(reading, resource, plan.changes, plan.forkPullRequests, false).join('\n'))
    const remediations = [...new Set(plan.unplaced.map((placed) => unplacedRemediation(placed.kind, plan.context)))]
    throw new CiPlacementError(
      `not written: ${plan.unplaced.map((placed) => `${placed.label} cannot be placed: ${placed.reason.detail}`).join('. ')}.`,
      2,
      `${remediations.join('; ')}, then run it again.`
    )
  }

  const next = nextCiBlock(current, plan)
  // a fixed policy moves every kind without a word when nothing says it needs secrets (#1425): say it of each kind that goes to a machine not trusted with them
  const unanswered = plan.changes.filter(
    (change) => change.changed && reading.needs[change.kind]?.secrets === undefined && reading.resources.machines.some((machine) => machine.label === change.to && !machine.trusted)
  )
  // the instructions an agent reads follow the placement through `sf agents refresh`: say which ones do not yet, whatever was written now
  // (a failure to look at them is never a failure of the command)
  const instructionsStale = async (): Promise<string[]> => (deps.staleInstructions === undefined ? [] : await deps.staleInstructions().catch(() => []))
  if (isDeepStrictEqual(next, current)) {
    const stale = await instructionsStale()
    if (options.json)
      // nothing moves when the placement is already recorded, so there is nothing unanswered to warn of
      deps.out(JSON.stringify(policyJson({ resource, changes: plan.changes, written: false, unchanged: true, forkPullRequests: plan.forkPullRequests, instructionsStale: stale }), null, 2))
    else {
      deps.out('Already the placement; .saasfoundry.json is unchanged.')
      if (stale.length > 0) deps.out(staleInstructionsLine(stale))
    }
    return 'unchanged'
  }

  const show = (written: boolean, refused = false, stale: readonly string[] = [], definitions?: DefinitionsStatus) => {
    if (options.json)
      deps.out(
        JSON.stringify(
          policyJson({
            resource,
            changes: plan.changes,
            written,
            refused,
            forkPullRequests: plan.forkPullRequests,
            instructionsStale: stale,
            secretsUnanswered: unanswered.map((change) => change.kind),
            ...(definitions ? { definitions: definitions.state } : {})
          }),
          null,
          2
        )
      )
  }
  if (!options.json) {
    const width = Math.max(0, ...unanswered.map((change) => change.label.length))
    const warnings =
      unanswered.length === 0
        ? []
        : [
            '',
            'Nothing says whether these kinds need secrets, and they move to a machine not trusted with them. Say it first:',
            ...unanswered.map((change) => `  ${change.label.padEnd(width)}  -> ${change.to}  sf ci policy set-needs ${change.kind} --secrets (or --no-secrets)`)
          ]
    deps.out([...previewLines(reading, resource, plan.changes, plan.forkPullRequests), ...warnings].join('\n'))
  }

  if (options.dryRun) {
    show(false)
    return 'previewed'
  }
  if (!options.yes) {
    if (!deps.interactive) {
      show(false, true)
      throw new CiPlacementError(
        'not written: the developer validates the placement above.',
        2,
        'Read it, then run it again with --yes. An agent shows the preview to the developer and passes --yes only on their answer.'
      )
    }
    // `--json` has no room for a question: the output is the preview, which a prompt would hold back until it is answered. At a terminal it
    // is refused the way a run with no terminal is, with the preview printed first, so that the answer to a prompt is never asked blind.
    if (options.json) {
      show(false, true)
      throw new CiPlacementError(
        'not written: --json does not ask for a confirmation, so nobody validated the placement above.',
        2,
        'Read it, then run it again with --yes to write it, or without --json to be asked. --dry-run --json only shows it.'
      )
    }
    if (!(await deps.confirm(`Record this placement in .saasfoundry.json?`))) {
      if (!options.json) deps.out('Nothing written.')
      show(false)
      return 'declined'
    }
  }

  await recordCiPolicy({ root, expected: current, next })
  const stale = await instructionsStale()
  if (!options.json) {
    deps.out('Recorded in .saasfoundry.json.')
    if (stale.length > 0) deps.out(staleInstructionsLine(stale))
  }
  // The CI definitions follow the placement (#1419): the policy is written, so say whether the workflow no longer matches it. Nothing is written for it.
  const definitions = await deps.definitions?.()
  if (!options.json) for (const line of definitions?.lines ?? []) deps.out(line)
  show(true, false, stale, definitions)
  return 'written'
}

/** What the developer is told when the agent instructions no longer say what the placement does. */
const staleInstructionsLine = (paths: readonly string[]): string => `The agent instructions follow the placement: run sf agents refresh to update ${paths.join(', ')}.`
