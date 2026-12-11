import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Proof that a generated monorepo installed from the lock it shipped with (#1405).
 *
 * The shipped lock holds every package any module selection asks for, so the install keeps those
 * versions and prunes the rest. A package the generated lock holds at a version the shipped lock
 * does not is one npm resolved against the registry at install time: the exposure #1405 removes
 * (a release published minutes earlier, whose tarball was not served yet, broke the v1.5.0 lane).
 */

interface LockEntry {
  version?: string
  link?: boolean
}

interface Lock {
  packages?: Record<string, LockEntry>
}

/** `name@version` of every installed (not linked) package in a lock. */
function installedReleases(lock: Lock): Set<string> {
  const releases = new Set<string>()
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const marker = path.lastIndexOf('node_modules/')
    if (marker === -1 || entry.link === true || typeof entry.version !== 'string') continue
    releases.add(`${path.slice(marker + 'node_modules/'.length)}@${entry.version}`)
  }
  return releases
}

/** Releases the generated lock holds that the shipped lock does not, sorted. Empty when the install resolved nothing new. */
export function releasesOutsideShippedLock(shipped: Lock, generated: Lock): string[] {
  const known = installedReleases(shipped)
  return [...installedReleases(generated)].filter((release) => !known.has(release)).sort()
}

/** The shipped monorepo lock of a CLI checkout, named for `projectName` as `sf new` names it. */
export function readShippedMonorepoLock(cliPath: string, projectName: string): Lock {
  const template = readFileSync(join(cliPath, 'scaffolds', 'overlays', 'monorepo', 'root', 'package-lock.json'), 'utf8')
  return JSON.parse(template.split('{{PROJECT_NAME}}').join(projectName)) as Lock
}
