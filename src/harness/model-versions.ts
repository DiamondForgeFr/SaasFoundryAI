import { mapReportedModel, plainlyOfFamily } from './model-ids'
import { catalogueFamilies, modelFamily } from './model-prices'

export { mapReportedModel, plainlyOfFamily }

/**
 * Versions and families of models (#1517, FR-AEX-017).
 *
 * A **version** is the exact model a host ran (`claude-sonnet-5-6`, a dated snapshot of it being the same version). A **family** is what a
 * tier can name instead of a version (`sonnet`): the host then runs the version of the family it resolves (normally the latest, the session's own
 * version when it is of the same family). The two are kept apart on purpose:
 *
 * - the ledger keeps the version that ran, as the host reports it;
 * - the family comes from the alias a tier names or from the price catalogue, **never from the shape of an id**: a vendor can rename its
 *   models, and a family guessed from a name is a guess about what a statistic measures.
 */

/** The same model under its dated snapshot is the same version. */
export const versionKey = (model: string): string => model.replace(/[-@]\d{8}$/, '')

const FAMILIES: ReadonlySet<string> = new Set(catalogueFamilies())

/** Whether a model name is a family alias (`opus`, `sonnet`, `haiku`): a request for the version of the family the host resolves, not a version. */
export const isFamilyAlias = (model: string | null | undefined): model is string => typeof model === 'string' && FAMILIES.has(model)

/** The family of a model: an alias names its own, a version says it in the price catalogue. Undefined when nothing says it. */
export const familyOf = (model: string | null | undefined): string | undefined => (isFamilyAlias(model) ? model : modelFamily(model))

/**
 * Whether two model names are of one family. Equal names are, whatever the catalogue knows; otherwise both families must be known and
 * equal, so a model nobody listed never joins a family by resemblance.
 */
export function sameFamily(left: string, right: string): boolean {
  if (left === right) return true
  const family = familyOf(left)
  return family !== undefined && family === familyOf(right)
}

/**
 * The key of a model a tier (or a stored ladder entry) names: the Anthropic id it stands for, a dated snapshot being the same version. A tier
 * that pins a cloud id (`us.anthropic.claude-sonnet-5-5-v1:0`) is keyed as the id the capture now stores for its runs, so the two meet.
 */
export const declaredVersionKey = (model: string): string => versionKey(mapReportedModel(model) ?? model)
