import { compareCliVersions } from './instruction-diagnostics'

/**
 * The npm channel a CLI follows (#1401). A release candidate `X.Y.Z-N` is published under the `next` dist-tag, never under
 * `latest`: a project that installed `saasfoundryai-cli@next` follows `next`, a project on a public `X.Y.Z` follows `latest`.
 * The channel is read from the running version alone, so it is known offline.
 */
export type ReleaseChannel = 'latest' | 'next'

/** The dist-tags of the package on the registry that `sf status` reads: the two it follows. */
export interface DistTags {
  latest?: string
  next?: string
}

/** What the registry says about the package, or `undefined` when it could not be asked: injectable, so a spec asks no registry. */
export type DistTagsProbe = () => Promise<DistTags | undefined>

export const CLI_PACKAGE_NAME = 'saasfoundryai-cli'

/**
 * The public npm registry, the only one `sf status` reads. The registry a project configures for itself (a mirror, a proxy) is not
 * consulted: the dist-tags it carries can lag, and reading the npm configuration would make the report depend on the developer's setup.
 */
export const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org'

/** A short bound: the probe runs on a command people wait for, and a registry that does not answer is no reason to hold the report. */
export const DIST_TAGS_TIMEOUT_MS = 3000

/** `next` for a version with a prerelease part, `latest` for a public one, `undefined` for anything that is no semver version. */
export function releaseChannelOf(version: string): ReleaseChannel | undefined {
  if (/^\d+\.\d+\.\d+-[0-9A-Za-z.-]+(?:\+[0-9A-Za-z.-]+)?$/.test(version.trim())) return 'next'
  if (/^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/.test(version.trim())) return 'latest'
  return undefined
}

/** `1.6.0` for `1.6.0-1`: the public version a candidate leads to. */
export function baseVersionOf(version: string): string {
  return version.trim().replace(/[-+].*$/, '')
}

/** The dist-tags of the CLI package on the public registry (`GET /-/package/<name>/dist-tags`), or `undefined` when it cannot be read in time. Never throws. */
export async function fetchDistTags(registry: string = PUBLIC_NPM_REGISTRY, timeoutMs: number = DIST_TAGS_TIMEOUT_MS): Promise<DistTags | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${registry.replace(/\/+$/, '')}/-/package/${CLI_PACKAGE_NAME}/dist-tags`, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) return undefined
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
    const tags: DistTags = {}
    for (const tag of ['latest', 'next'] as const) {
      const value = (body as Record<string, unknown>)[tag]
      // A tag that is no version is dropped: the comparisons below read versions only
      if (typeof value === 'string' && compareCliVersions(value, value) !== undefined) tags[tag] = value.trim()
    }
    return tags
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * What the dist-tags say to a CLI of this channel:
 * - on `next`, the public release `latest` once it is at or above the candidate's version (leave the channel), otherwise a newer candidate;
 * - on `latest`, a newer public release, which is not urgent.
 */
export type ReleaseAdvice = { kind: 'public-release'; latest: string } | { kind: 'newer-candidate'; next: string } | { kind: 'newer-public'; latest: string } | { kind: 'current' }

export function releaseAdvice(version: string, channel: ReleaseChannel, tags: DistTags): ReleaseAdvice {
  if (channel === 'next') {
    // The public release of the version this candidate leads to, or a later one: `next` is not moved by it, so it is left behind
    if (tags.latest && (compareCliVersions(tags.latest, baseVersionOf(version)) ?? -1) >= 0) return { kind: 'public-release', latest: tags.latest }
    if (tags.next && (compareCliVersions(tags.next, version) ?? -1) > 0) return { kind: 'newer-candidate', next: tags.next }
    return { kind: 'current' }
  }
  if (tags.latest && (compareCliVersions(tags.latest, version) ?? -1) > 0) return { kind: 'newer-public', latest: tags.latest }
  return { kind: 'current' }
}
