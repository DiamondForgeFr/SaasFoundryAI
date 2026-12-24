import { catalogueFamilies, modelFamily } from './model-prices'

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

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
/** The cross-region prefix of a cloud inference profile: `global.anthropic.`, `us.anthropic.`, `eu.anthropic.`, or none. */
const CLOUD_PREFIX = /^(?:[a-z]+(?:-[a-z]+)?\.)?anthropic\./
/** The revision a cloud appends to a model id (`-v1:0`). */
const CLOUD_REVISION = /-v\d+(?::\d+)?$/

/**
 * The Anthropic id of a model a host reported, or null when it cannot be told: the run is then `version unknown`, kept and counted in no
 * window. A cloud decoration is removed (`global.anthropic.claude-sonnet-5-6-20261201-v1:0`, `claude-sonnet-5-6@20261201`) because it
 * names the same model; an ARN names an inference profile, which says nothing about the version behind it, and is never read. A family
 * alias is returned as it is: it is a valid thing to have been reported, and `isFamilyAlias` says it is no version.
 */
export function mapReportedModel(reported: unknown): string | null {
  if (typeof reported !== 'string') return null
  let id = reported.trim()
  if (!id || id.startsWith('<') || /^arn:/i.test(id)) return null
  if (CLOUD_PREFIX.test(id)) id = id.replace(CLOUD_PREFIX, '').replace(CLOUD_REVISION, '')
  id = id.replace(/@(\d{8})$/, '-$1')
  return MODEL_ID.test(id) ? id : null
}

/**
 * The key of a model a tier (or a stored ladder entry) names: the Anthropic id it stands for, a dated snapshot being the same version. A tier
 * that pins a cloud id (`us.anthropic.claude-sonnet-5-5-v1:0`) is keyed as the id the capture now stores for its runs, so the two meet.
 */
export const declaredVersionKey = (model: string): string => versionKey(mapReportedModel(model) ?? model)

/**
 * Whether a model's name plainly puts it in a family: `claude-<family>-…`, or the older `claude-3-5-<family>-…` and `claude-3-<family>-…`, in any
 * case, a cloud decoration removed. It is the other way to know a family, and it is used only where a mistake is harmless: a floor excludes, so an
 * uncatalogued `claude-haiku-5-6`, a `CLAUDE-HAIKU-5-5` or a `claude-3-5-haiku-20241022` stays off the kinds Haiku is kept off, where a statistic
 * would be filed under a family nobody confirmed. A statistic never reads a family from a name, and nothing here changes the version a stored run
 * is attributed to (`mapReportedModel`, `familyOf` and `sameFamily` read names exactly as they did).
 */
export function plainlyOfFamily(family: string, model: string): boolean {
  const id = mapReportedModel(model.trim().toLowerCase())
  return id !== null && /^[a-z][a-z0-9-]*$/.test(family) && new RegExp(`^claude-(?:\\d+(?:-\\d+)?-)?${family}(?:-|$)`).test(id)
}
