/**
 * The versions of lines (#1433, FR-LINES-002): what a milestone title or a branch name says about a release, and which of
 * two releases comes first.
 *
 * A version is strict semver (https://semver.org), with one tolerance: a single leading `v` or `V`, which is how a forge
 * milestone is usually titled (`v1.6.0`) and how a branch is sometimes named (`rc-v1.6.0`). Anything else is not a version:
 * `next`, `1.6`, `1.6.0.1`, `vv1.6.0`. Build metadata (`+build`) takes no part in precedence, so it takes none in identity
 * either: `1.6.0+a` and `1.6.0` are the same version, written without it.
 */
export interface Version {
  /** The canonical text: no leading `v`, no build metadata. It is what a line reports as its version. */
  text: string
  major: number
  minor: number
  patch: number
  /** The dot-separated identifiers after the `-`; empty for a release. */
  prerelease: string[]
}

const IDENTIFIER = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)'
const SEMVER = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`)

/** A strict semver string (no `v`), or `null`. */
export function parseVersion(text: string): Version | null {
  const match = SEMVER.exec(text)
  if (match === null) return null
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number)
  if (![major, minor, patch].every(Number.isSafeInteger)) return null
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  return { text: `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`, major, minor, patch, prerelease }
}

/** The version a milestone title or a branch capture names: one leading `v` or `V` is dropped, the rest must be strict semver. */
export function parseVersionTitle(title: string): Version | null {
  return parseVersion(/^[vV]/.test(title) ? title.slice(1) : title)
}

const isNumeric = (identifier: string): boolean => /^\d+$/.test(identifier)

/** Semver precedence: a negative number when `a` ships before `b`, a positive one after, `0` for the same version. A prerelease comes before its release. */
export function compareVersions(a: Version, b: Version): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1
  const shared = Math.min(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < shared; index++) {
    const [left, right] = [a.prerelease[index], b.prerelease[index]]
    if (left === right) continue
    // numeric identifiers compare as numbers and come before the alphanumeric ones, which compare as text
    if (isNumeric(left) && isNumeric(right)) return Number(left) < Number(right) ? -1 : 1
    if (isNumeric(left) !== isNumeric(right)) return isNumeric(left) ? -1 : 1
    return left < right ? -1 : 1
  }
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1
}
