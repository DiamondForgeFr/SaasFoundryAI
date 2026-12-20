import { plainText } from '../lines/render'
import type { CiArch, CiKind, CiKindNeeds, CiPlatform } from '../types'
import { isObject, orList, shown, type CiConfigIssue } from './config-issue'
import { CI_KINDS } from './kinds'
import { CI_ARCHES, CI_PLATFORMS, reportUnlistedKeys } from './resources'

/**
 * `ci.needs` of `.saasfoundry.json` (#1416, FR-CIP-002): what each kind of work needs of the resource it runs on, so that the hard constraints
 * of a placement have something to read. Nothing else in the manifest says that a release signs, or that a build is bound to macOS.
 *
 * ```json
 * "needs": { "release": { "secrets": true, "platform": "macos" } }
 * ```
 *
 * The key is optional, and so is each key of it: **absence means no kind needs anything**, so no constraint but the one on fork pull requests
 * can apply, and a project that declares nothing is placed exactly as before. The CLI does not run the schema at run time, so a hand-edited value
 * that does not hold is reported in `issues` and left out, never thrown. What stays of a need is never looser than what was written: a need that
 * is not an object is read as no need (and reported, which makes `sf workflow validate` fail and blocks `sf ci policy set`), while a need with one
 * bad key keeps the other keys that hold.
 */

/** The keys a need holds. Another key is reported by its name and never echoed. */
export const CI_NEEDS_KEYS: readonly string[] = ['secrets', 'platform', 'arch']

export interface CiNeedsReading {
  /** The needs that hold, for the kinds that declare one. A kind that is not here needs nothing. */
  needs: Partial<Record<CiKind, CiKindNeeds>>
  issues: CiConfigIssue[]
}

const NO_NEED = 'the kind is read as needing nothing it did not state'

/** The needs a manifest declares. `manifest` is whatever was parsed from `.saasfoundry.json`: the reader never throws. */
export function readCiNeeds(manifest: unknown): CiNeedsReading {
  const issues: CiConfigIssue[] = []
  const ci = isObject(manifest) ? manifest.ci : undefined
  if (!isObject(ci) || ci.needs === undefined) return { needs: {}, issues }

  const block = ci.needs
  if (!isObject(block)) {
    issues.push({
      path: 'ci.needs',
      issue: `ci.needs is ${shown(block)}, which is not an object: no kind is read as needing anything.`,
      remediation: 'Make ci.needs an object with the kinds of work as keys, such as { "release": { "secrets": true } }, in .saasfoundry.json, or remove it.'
    })
    return { needs: {}, issues }
  }

  for (const key of Object.keys(block)) {
    if (!(CI_KINDS as readonly string[]).includes(key))
      issues.push({
        path: `ci.needs.${plainText(key)}`,
        issue: `ci.needs.${shown(key)} is not a kind of work (${CI_KINDS.join(', ')}): it is ignored.`,
        remediation: `Remove ${shown(key)} from ci.needs in .saasfoundry.json, or rename it to one of ${CI_KINDS.join(', ')}.`
      })
  }

  const needs: Partial<Record<CiKind, CiKindNeeds>> = {}
  for (const kind of CI_KINDS) {
    const value = block[kind]
    if (value === undefined) continue
    const path = `ci.needs.${kind}`
    if (!isObject(value)) {
      issues.push({
        path,
        issue: `${path} is ${shown(value)}, which is not an object: ${NO_NEED}.`,
        remediation: `Make ${path} an object such as { "secrets": true, "platform": "macos" } in .saasfoundry.json, or remove it.`
      })
      continue
    }
    reportUnlistedKeys(value, CI_NEEDS_KEYS, path, 'a need says whether a kind uses secrets and which platform it runs on', issues, false)

    const need: CiKindNeeds = {}
    if (value.secrets !== undefined) {
      if (typeof value.secrets === 'boolean') need.secrets = value.secrets
      else
        issues.push({
          path: `${path}.secrets`,
          issue: `${path}.secrets is ${shown(value.secrets)}, which is not true or false: it is left out.`,
          remediation: `Set ${path}.secrets to true when the kind uses secrets (signing certificates, keys), else false, in .saasfoundry.json, or remove it.`
        })
    }
    if (value.platform !== undefined) {
      if ((CI_PLATFORMS as readonly unknown[]).includes(value.platform)) need.platform = value.platform as CiPlatform
      else
        issues.push({
          path: `${path}.platform`,
          issue: `${path}.platform is ${shown(value.platform)}, which is not ${orList(CI_PLATFORMS)}: it is left out.`,
          remediation: `Set ${path}.platform to ${orList(CI_PLATFORMS)} in .saasfoundry.json, or remove it.`
        })
    }
    if (value.arch !== undefined) {
      if ((CI_ARCHES as readonly unknown[]).includes(value.arch)) need.arch = value.arch as CiArch
      else
        issues.push({
          path: `${path}.arch`,
          issue: `${path}.arch is ${shown(value.arch)}, which is not ${orList(CI_ARCHES)}: it is left out.`,
          remediation: `Set ${path}.arch to ${orList(CI_ARCHES)} in .saasfoundry.json, or remove it.`
        })
    }
    if (Object.keys(need).length > 0) needs[kind] = need
  }
  return { needs, issues }
}

/** The kinds that state a need, in the order they are shown. */
export function kindsWithNeeds(needs: Partial<Record<CiKind, CiKindNeeds>>): CiKind[] {
  return CI_KINDS.filter((kind) => needs[kind] !== undefined)
}
