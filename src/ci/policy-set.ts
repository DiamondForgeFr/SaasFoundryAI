import { isDeepStrictEqual } from 'node:util'

import { isObject, orList } from './config-issue'
import { nextCiBlock, planFixedPolicy, readCiPlacement } from './placement'
import { CiPlacementError, readProjectManifest, recordCiPolicy } from './placement-record'
import { policyJson, previewLines } from './placement-view'

/**
 * `sf ci policy set fixed <resource>` (#1415, FR-CIP-001, AC-2): shows the placement the policy gives and writes it only after the developer
 * validated it. The placement is the developer's choice (UR-CIP-001), so a run that nobody validated writes nothing: with `--yes` (the flag is
 * the validation, and a permission prompt asks for it), or at a prompt where the answer is yes. Without a terminal and without `--yes` the
 * command shows the preview, refuses (exit 2) and says what to do, and so it does for `--json` without `--yes` at a terminal, which never
 * prompts (its output is the preview). The logic is here, with the terminal, the prompt and the output injected, so
 * that a spec drives every path; `src/commands/ci.ts` wires them to the process.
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
}

export type PolicySetOutcome = 'written' | 'unchanged' | 'previewed' | 'declined'

/** Why the placement cannot be previewed: a part of the block does not hold. Overflow is left out, which this command does not change. */
function blockingIssues(reading: ReturnType<typeof readCiPlacement>) {
  return reading.issues.filter((issue) => !issue.path.startsWith('ci.overflow'))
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
  const reading = readCiPlacement(manifest)
  const current = isObject(manifest) ? manifest.ci : undefined
  const blocking = blockingIssues(reading)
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

  const plan = planFixedPolicy(reading, resource)
  if (!plan.ok) {
    throw new CiPlacementError(
      `${resource} is not a declared resource (declared: ${plan.declared.join(', ')}).`,
      2,
      `Run sf ci policy set fixed ${orList(plan.declared)}, or declare the machine in ci.resources.machines first.`
    )
  }

  const next = nextCiBlock(current, plan)
  if (isDeepStrictEqual(next, current)) {
    if (options.json) deps.out(JSON.stringify(policyJson({ resource, changes: plan.changes, written: false, unchanged: true }), null, 2))
    else deps.out('Already the placement; .saasfoundry.json is unchanged.')
    return 'unchanged'
  }

  const show = (written: boolean, refused = false) => {
    if (options.json) deps.out(JSON.stringify(policyJson({ resource, changes: plan.changes, written, refused }), null, 2))
  }
  if (!options.json) deps.out(previewLines(reading, resource, plan.changes).join('\n'))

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
  if (!options.json) deps.out('Recorded in .saasfoundry.json.')
  show(true)
  return 'written'
}
