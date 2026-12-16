import { plainText } from '../lines/render'
import type { CiOverflow, CiOverflowCondition } from '../types'

/**
 * `ci.overflow` of `.saasfoundry.json` (#1456, FR-CIP-001): where the jobs of the local CI may run when this computer is
 * loaded. `to` is `github` (the repository's own runners) or the label of a machine that `ci.resources` declares, `when`
 * is the condition: `loaded`, the only one. SaaSFoundry never measures the load: the executor that runs the jobs
 * (MoltenTerm) decides when `when` holds, and this key only says where the work may go.
 *
 * The key is optional and **absence means nothing overflows**: every job stays on the computer that drives the ticket, in
 * a new project and in one that was already there. The schema keeps validating older manifests, nothing writes the key
 * out and no migration is needed (see .claude/docs/migration-framework.md, "When NOT to add a migration"). The CLI does
 * not run the schema at run time, so a hand-edited value that does not hold is unusable, reads as "nothing overflows",
 * and is reported in `issues`, which `sf workflow validate` prints.
 *
 * Until `ci.resources` declares machines (#1415) the only target accepted is `github`: a machine label names a machine
 * nobody declared, so it is refused here although the schema already holds its shape.
 */

/** `ci.overflow.when`: the conditions under which the jobs may go elsewhere. */
export const CI_OVERFLOW_CONDITIONS: readonly CiOverflowCondition[] = ['loaded']

/** `ci.overflow.to` for the repository's own runners; any other target is the label of a declared machine. */
export const CI_OVERFLOW_GITHUB = 'github'

/**
 * A target is `github` or a machine label: letters and digits joined by one `.`, `_` or `-`, so that it is safe in a status
 * description and a command line, and never only digits and dots, which is how an address reads (`10.0.0.1`): a label names
 * a machine `ci.resources` declares, it does not locate one. The schema carries the same expression
 * (`schemas/saasfoundry-manifest.schema.json`), and a test keeps the two equal.
 */
export const CI_OVERFLOW_TARGET_PATTERN = /^(?![0-9.]+$)[A-Za-z0-9]+([._-][A-Za-z0-9]+)*$/

/** The longest target, in the schema as in the reader. */
export const CI_OVERFLOW_TARGET_MAX_LENGTH = 32

/** A hand-edited value the reader could not use: where it is, what is wrong with it, and how to fix it. */
export interface CiOverflowIssue {
  path: string
  issue: string
  remediation: string
}

export interface CiOverflowReading {
  /** The declared overflow, or `null` when the key is absent or unusable: the jobs then stay on this computer. */
  overflow: CiOverflow | null
  issues: CiOverflowIssue[]
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A value as it appears in a message: JSON, so that no line break gets through, then `plainText`, so that no DEL, C1 control
 * or bidirectional override does either (the value is whatever was typed in a file that other people commit), and cut so
 * that a pasted blob does not flood the output.
 */
function shown(value: unknown): string {
  const text = Array.from(plainText(JSON.stringify(value) ?? String(value)))
  return text.length > 60 ? `${text.slice(0, 57).join('')}...` : text.join('')
}

const STAYS_LOCAL = 'nothing overflows, every job stays on this computer'

/**
 * The overflow a manifest declares, or `null` when it declares none or none that holds. `manifest` is whatever was parsed
 * from `.saasfoundry.json`, so the block may not be what the schema says (hand-edited): the reader never throws, and an
 * unusable block is reported whole, never half-read, so that the jobs stay local rather than go somewhere the developer
 * did not mean. A key of `ci` or of `ci.overflow` that a later release adds is ignored here, which the schema is the one to
 * refuse (as `readLineSettings` does for `workflow.lines`). An absent key is no issue.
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

  const { to, when } = block
  const unusable = (path: string, issue: string, remediation: string) => issues.push({ path, issue: `${issue}: ${STAYS_LOCAL}.`, remediation })

  if (typeof to !== 'string' || to.length > CI_OVERFLOW_TARGET_MAX_LENGTH || !CI_OVERFLOW_TARGET_PATTERN.test(to)) {
    unusable(
      'ci.overflow.to',
      to === undefined
        ? 'ci.overflow.to is missing'
        : `ci.overflow.to is ${shown(to)}, which is not github or a machine label (at most ${CI_OVERFLOW_TARGET_MAX_LENGTH} letters and digits, joined by one ".", "_" or "-", and not only digits and dots)`,
      `Set ci.overflow.to to ${CI_OVERFLOW_GITHUB} in .saasfoundry.json, or remove ci.overflow.`
    )
  } else if (to.toLowerCase() === CI_OVERFLOW_GITHUB && to !== CI_OVERFLOW_GITHUB) {
    unusable(
      'ci.overflow.to',
      `ci.overflow.to is ${shown(to)}, did you mean ${CI_OVERFLOW_GITHUB} (the target is written in lowercase)`,
      `Set ci.overflow.to to ${CI_OVERFLOW_GITHUB} in .saasfoundry.json, or remove ci.overflow.`
    )
  } else if (to !== CI_OVERFLOW_GITHUB) {
    unusable(
      'ci.overflow.to',
      `ci.overflow.to is ${shown(to)}, which names a machine, and no machine is declared (ci.resources comes with #1415): the only target accepted is ${CI_OVERFLOW_GITHUB}`,
      `Set ci.overflow.to to ${CI_OVERFLOW_GITHUB} in .saasfoundry.json, or remove ci.overflow.`
    )
  }

  if (!(CI_OVERFLOW_CONDITIONS as readonly unknown[]).includes(when)) {
    unusable(
      'ci.overflow.when',
      when === undefined ? 'ci.overflow.when is missing' : `ci.overflow.when is ${shown(when)}, which is not ${CI_OVERFLOW_CONDITIONS.join(' or ')}`,
      `Set ci.overflow.when to ${CI_OVERFLOW_CONDITIONS.join(' or ')} in .saasfoundry.json, or remove ci.overflow.`
    )
  }

  if (issues.length > 0) return { overflow: null, issues }
  return { overflow: { to: to as string, when: when as CiOverflowCondition }, issues }
}
