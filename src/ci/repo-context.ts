import { execFile } from 'node:child_process'

import type { CiArch, CiPlatform } from '../types'
import type { LocalPlatform, PlacementContext, RepositoryVisibility } from './constraints'

/**
 * What the hard constraints of a placement read about where the placement is read (#1416): the visibility of the repository, from GitHub, and
 * the platform of this computer. `readCiPlacement` stays pure: this file is the one that looks, and the callers (`sf ci placement`,
 * `sf ci policy set`) hand the result to it. The GitHub answer is never recorded in the manifest, and never an error: a repository with no
 * GitHub remote, no `gh`, no access or no answer within the time is "not read", which the rule on fork pull requests treats as public.
 */

/** Runs `gh` with the given arguments in the project and resolves its standard output. */
export type GhRunner = (args: string[]) => Promise<string>

/** How long `gh` has to answer. A slow network must not hold `sf ci placement`. */
export const VISIBILITY_TIMEOUT_MS = 10_000

export interface RepositoryFacts {
  /** The visibility GitHub answered, or `undefined` when it was not read. */
  visibility?: RepositoryVisibility
  source: 'github' | 'unknown'
  /** The platform of this computer, when it is one the manifest names. */
  localPlatform?: LocalPlatform
}

function ghIn(cwd: string): GhRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile('gh', args, { cwd, timeout: VISIBILITY_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
    })
}

const VISIBILITIES: readonly RepositoryVisibility[] = ['public', 'private', 'internal']

/** The visibility of the repository `cwd` belongs to, or `undefined` when GitHub did not say. */
export async function readVisibility(cwd: string, gh: GhRunner = ghIn(cwd)): Promise<RepositoryVisibility | undefined> {
  try {
    const answer = (await gh(['api', 'repos/{owner}/{repo}', '--jq', '.visibility'])).trim().toLowerCase()
    return VISIBILITIES.find((visibility) => visibility === answer)
  } catch {
    return undefined
  }
}

const PLATFORMS: Readonly<Record<string, CiPlatform>> = { darwin: 'macos', linux: 'linux', win32: 'windows' }
const ARCHES: Readonly<Record<string, CiArch>> = { x64: 'x64', arm64: 'arm64' }

/** The platform of a computer, as the manifest names it, from what Node reports. `undefined` for a platform the manifest does not name. */
export function localPlatformOf(platform: string = process.platform, arch: string = process.arch): LocalPlatform | undefined {
  const mapped = PLATFORMS[platform]
  if (mapped === undefined) return undefined
  const mappedArch = ARCHES[arch]
  return mappedArch === undefined ? { platform: mapped } : { platform: mapped, arch: mappedArch }
}

/** What is known about the repository and this computer, for a placement. Never throws and never waits longer than `VISIBILITY_TIMEOUT_MS`. */
export async function readRepositoryFacts(params: { cwd: string; gh?: GhRunner; platform?: string; arch?: string }): Promise<RepositoryFacts> {
  const visibility = await readVisibility(params.cwd, params.gh)
  const localPlatform = localPlatformOf(params.platform, params.arch)
  return { ...(visibility !== undefined ? { visibility } : {}), source: visibility !== undefined ? 'github' : 'unknown', ...(localPlatform !== undefined ? { localPlatform } : {}) }
}

/** The part of the facts a constraint reads. */
export function contextOf(facts: RepositoryFacts | undefined): PlacementContext {
  if (facts === undefined) return {}
  return { ...(facts.visibility !== undefined ? { visibility: facts.visibility } : {}), ...(facts.localPlatform !== undefined ? { localPlatform: facts.localPlatform } : {}) }
}
