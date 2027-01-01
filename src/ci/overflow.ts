import type { CiOverflow, CiOverflowCondition } from '../types'
import { isObject, orList, shown, type CiConfigIssue } from './config-issue'
import { CI_MACHINE_LABEL_MAX_LENGTH, CI_MACHINE_LABEL_PATTERN, CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, isMachineLabel, readCiResources, reportUnlistedKeys } from './resources'

/**
 * `ci.overflow` of `.saasfoundry.json` (#1456, FR-CIP-001): where the jobs of the local CI may run when this computer is
 * loaded. `to` is `github` (the repository's own runners) or the label of a machine that `ci.resources.machines` declares
 * (#1415), `when` is the condition: `loaded`, the only one. SaaSFoundry never measures the load: the executor that runs the jobs
 * (MoltenTerm) decides when `when` holds, and this key only says where the work may go.
 *
 * The key is optional and **absence means nothing overflows**: every job stays on the computer that drives the ticket, in
 * a new project and in one that was already there. The CLI does not run the schema at run time, so a hand-edited value that does
 * not hold is unusable, reads as "nothing overflows", and is reported in `issues`, which `sf workflow validate` prints.
 *
 * A target that is not a declared resource is refused here although the schema holds its shape: draft-07 cannot say that a
 * value names an entry of another list, so the reader is the one that knows which machines are declared (FR-CIP-001, AC-5).
 * `local` is refused too: the overflow goes away from this computer.
 */

/** `ci.overflow.when`: the conditions under which the jobs may go elsewhere. */
export const CI_OVERFLOW_CONDITIONS: readonly CiOverflowCondition[] = ['loaded']

/** `ci.overflow.to` for the repository's own runners; any other target is the label of a declared machine. */
export const CI_OVERFLOW_GITHUB = CI_RESOURCE_GITHUB

/** A target is `github` or a machine label: the one shape (`CI_MACHINE_LABEL_PATTERN`), which the schema carries too. */
export const CI_OVERFLOW_TARGET_PATTERN = CI_MACHINE_LABEL_PATTERN

/** The longest target, in the schema as in the reader. */
export const CI_OVERFLOW_TARGET_MAX_LENGTH = CI_MACHINE_LABEL_MAX_LENGTH

/** The keys `ci.overflow` holds (#1479). Another key is reported by its name and never echoed; the overflow stays usable without it. */
export const CI_OVERFLOW_KEYS: readonly string[] = ['to', 'when']

/** A hand-edited value the reader could not use: where it is, what is wrong with it, and how to fix it. */
export type CiOverflowIssue = CiConfigIssue

export interface CiOverflowReading {
  /** The declared overflow, or `null` when the key is absent or unusable: the jobs then stay on this computer. */
  overflow: CiOverflow | null
  issues: CiOverflowIssue[]
}

const STAYS_LOCAL = 'nothing overflows, every job stays on this computer'

/**
 * The overflow a manifest declares, or `null` when it declares none or none that holds. `manifest` is whatever was parsed
 * from `.saasfoundry.json`, so the block may not be what the schema says (hand-edited): the reader never throws, and an
 * unusable block is reported whole, never half-read, so that the jobs stay local rather than go somewhere the developer
 * did not mean. A key of `ci.overflow` that is not `to` or `when` is reported by its name (#1479), never echoed, and left out:
 * the overflow stays usable without it, and the issue blocks `sf ci policy set`, which would write it back. A key of `ci` itself is
 * reported by `readCiPlacement`. An absent key is no issue. The machines `to` may name are the usable ones of
 * `ci.resources.machines`: a machine that does not hold is reported by `readCiResources`, not again here.
 */
export function readCiOverflow(manifest: unknown): CiOverflowReading {
  const issues: CiOverflowIssue[] = []
  const ci = isObject(manifest) ? manifest.ci : undefined
  if (ci === undefined) return { overflow: null, issues }
  if (!isObject(ci)) {
    issues.push({
      path: 'ci',
      issue: `ci is ${shown(ci)}, which is not an object: ${STAYS_LOCAL}.`,
      remediation: 'Make ci an object with overflow in .saasfoundry.json, or remove it.'
    })
    return { overflow: null, issues }
  }

  const block = ci.overflow
  if (block === undefined) return { overflow: null, issues }
  if (!isObject(block)) {
    issues.push({
      path: 'ci.overflow',
      issue: `ci.overflow is ${shown(block)}, which is not an object: ${STAYS_LOCAL}.`,
      remediation: 'Make ci.overflow an object with to and when, such as { "to": "github", "when": "loaded" }, in .saasfoundry.json, or remove it.'
    })
    return { overflow: null, issues }
  }

  // a key the overflow never holds goes to `issues` but does not make the overflow unusable: `to` and `when` are read without it
  const stray: CiOverflowIssue[] = []
  reportUnlistedKeys(block, CI_OVERFLOW_KEYS, 'ci.overflow', 'an overflow names where the jobs may go and when, it does not locate or unlock a machine', stray)

  const { to, when } = block
  const unusable = (path: string, issue: string, remediation: string) => issues.push({ path, issue: `${issue}: ${STAYS_LOCAL}.`, remediation })

  const machines = readCiResources(manifest).machines.map((machine) => machine.label)
  const accepted = orList([CI_OVERFLOW_GITHUB, ...machines])
  const fix = `Set ci.overflow.to to ${accepted} in .saasfoundry.json, or remove ci.overflow.`

  if (!isMachineLabel(to)) {
    unusable(
      'ci.overflow.to',
      to === undefined
        ? 'ci.overflow.to is missing'
        : `ci.overflow.to is ${shown(to)}, which is not github or a machine label (at most ${CI_OVERFLOW_TARGET_MAX_LENGTH} letters and digits, joined by one "_" or "-", and not only digits)`,
      fix
    )
  } else if (to.toLowerCase() === CI_OVERFLOW_GITHUB && to !== CI_OVERFLOW_GITHUB) {
    unusable('ci.overflow.to', `ci.overflow.to is ${shown(to)}, did you mean ${CI_OVERFLOW_GITHUB} (the target is written in lowercase)`, fix)
  } else if (to.toLowerCase() === CI_RESOURCE_LOCAL) {
    unusable('ci.overflow.to', `ci.overflow.to is ${shown(to)}, which is this computer: the overflow goes away from it, to ${accepted}`, fix)
  } else if (to !== CI_OVERFLOW_GITHUB && !machines.includes(to)) {
    const near = machines.find((label) => label.toLowerCase() === to.toLowerCase())
    unusable(
      'ci.overflow.to',
      near !== undefined
        ? `ci.overflow.to is ${shown(to)}, did you mean ${near} (a machine label is written as declared)`
        : machines.length === 0
          ? `ci.overflow.to is ${shown(to)}, which names a machine, and no machine is declared in ci.resources.machines: the only target accepted is ${CI_OVERFLOW_GITHUB}`
          : `ci.overflow.to is ${shown(to)}, which names a machine that ci.resources.machines does not declare (declared: ${machines.join(', ')}): the targets accepted are ${accepted}`,
      fix
    )
  }

  if (!(CI_OVERFLOW_CONDITIONS as readonly unknown[]).includes(when)) {
    unusable(
      'ci.overflow.when',
      when === undefined ? 'ci.overflow.when is missing' : `ci.overflow.when is ${shown(when)}, which is not ${CI_OVERFLOW_CONDITIONS.join(' or ')}`,
      `Set ci.overflow.when to ${CI_OVERFLOW_CONDITIONS.join(' or ')} in .saasfoundry.json, or remove ci.overflow.`
    )
  }

  if (issues.length > 0) return { overflow: null, issues: [...stray, ...issues] }
  return { overflow: { to: to as string, when: when as CiOverflowCondition }, issues: stray }
}
