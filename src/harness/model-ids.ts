/**
 * What a model name says, read as text and nothing else (#1517, #1518). It imports nothing, so the price catalogue (`model-prices`) and the version
 * rules (`model-versions`) can both stand on it without one importing the other. `model-versions` re-exports it: callers keep their import.
 */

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
 * Whether a model's name plainly puts it in a family: `claude-<family>-…`, or the older `claude-3-5-<family>-…` and `claude-3-<family>-…`, in any
 * case, a cloud decoration removed. It is the other way to know a family, and it is used only where a mistake is harmless: a floor excludes, so an
 * uncatalogued `claude-haiku-5-6`, a `CLAUDE-HAIKU-5-5` or a `claude-3-5-haiku-20241022` stays off the kinds Haiku is kept off, where a statistic
 * would be filed under a family nobody confirmed. A statistic never reads a family from a name, and nothing here changes the version a stored run
 * is attributed to (`mapReportedModel`, `familyOf` and `sameFamily` read names exactly as they did).
 *
 * An estimated price (#1518) uses it to **refuse**: a version the table does not list is priced as the newest listed one of its tier's family, unless
 * its name is plainly of another family the table lists, so a `claude-opus-5-7` a `sonnet` tier ran (the Agent tool's `model` parameter, a forced
 * variable) is left unpriced, not priced as a Sonnet.
 */
export function plainlyOfFamily(family: string, model: string): boolean {
  const id = mapReportedModel(model.trim().toLowerCase())
  return id !== null && /^[a-z][a-z0-9-]*$/.test(family) && new RegExp(`^claude-(?:\\d+(?:-\\d+)?-)?${family}(?:-|$)`).test(id)
}
