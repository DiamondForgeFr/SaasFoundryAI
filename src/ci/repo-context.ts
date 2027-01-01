import { execFile } from 'node:child_process'

import { LINES_REMOTE } from '../lines/branches'
import { parseGithubRemote, type GithubRepository } from '../lines/protection'
import type { CiArch, CiPlatform } from '../types'
import type { LocalPlatform, PlacementContext, RepositoryVisibility } from './constraints'

/**
 * What the hard constraints of a placement read about where the placement is read (#1416): the visibility of the repository, from GitHub, and
 * the platform of this computer. `readCiPlacement` stays pure: this file is the one that looks, and the callers (`sf ci placement`,
 * `sf ci policy set`) hand the result to it. The GitHub answer is never recorded in the manifest, and never an error: a repository with no
 * GitHub remote, no `gh`, no access or no answer within the time is "not read", which the rule on fork pull requests treats as public.
 *
 * The repository that is asked is the one the project pushes to: its owner and name come from the URL of the push remote and are passed to `gh`
 * explicitly. The placeholder `{owner}/{repo}` is never used, because `gh` resolves it through `gh repo set-default`, which in a fork can name
 * the upstream: the visibility of someone else's repository would then decide where a pull request from a fork runs. A remote that is not a
 * GitHub repository gets no question at all.
 */

/** Runs `gh` with the given arguments in the project and resolves its standard output. */
export type GhRunner = (args: string[]) => Promise<string>

/** Runs `git` with the given arguments in the project and resolves its standard output. */
export type GitRunner = (args: string[]) => Promise<string>

/** How long `gh` has to answer. A slow network must not hold `sf ci placement`. */
export const VISIBILITY_TIMEOUT_MS = 10_000

/** How long `git` has to name the push remote: it reads the local configuration only. */
const REMOTE_TIMEOUT_MS = 10_000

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

function gitIn(cwd: string): GitRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile('git', args, { cwd, timeout: REMOTE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
    })
}

const VISIBILITIES: readonly RepositoryVisibility[] = ['public', 'private', 'internal']

/**
 * The GitHub repository the project pushes to, from the URL of its push remote (`git remote get-url --push`, which expands `insteadOf` and
 * `pushurl`, then the URL as configured), or `null` when that remote is not one. The URL is never printed: it may carry a credential.
 */
export async function readPushRepository(cwd: string, git: GitRunner = gitIn(cwd), env: NodeJS.ProcessEnv = process.env): Promise<GithubRepository | null> {
  for (const args of [
    ['remote', 'get-url', '--push', LINES_REMOTE],
    ['config', '--get', `remote.${LINES_REMOTE}.url`]
  ]) {
    try {
      const repository = parseGithubRemote(await git(args), env)
      if (repository !== null) return repository
    } catch {
      // no such remote, or no git: the next way of naming it, then "not read"
    }
  }
  return null
}

/** The visibility of the repository the project pushes to, or `undefined` when GitHub did not say, or when the push remote is not a GitHub repository. */
export async function readVisibility(cwd: string, gh: GhRunner = ghIn(cwd), git: GitRunner = gitIn(cwd), env: NodeJS.ProcessEnv = process.env): Promise<RepositoryVisibility | undefined> {
  return readVisibilityOf(await readPushRepository(cwd, git, env), gh)
}

/**
 * The visibility of a repository that was already read, or `undefined` when GitHub did not say or there is none (`null`). A caller that goes on to use the
 * repository (the kit of `sf ci machine join` registers a runner with it) reads it once and asks about that same one, so that a push remote that changes in
 * between cannot make the repository it asked about differ from the one it uses (#1420).
 */
export async function readVisibilityOf(repository: GithubRepository | null, gh: GhRunner): Promise<RepositoryVisibility | undefined> {
  if (repository === null) return undefined
  try {
    const answer = (await gh(['api', '--hostname', repository.host, `repos/${repository.owner}/${repository.repo}`, '--jq', '.visibility'])).trim().toLowerCase()
    return VISIBILITIES.find((visibility) => visibility === answer)
  } catch {
    return undefined
  }
}

/**
 * The names of the checks that the rulesets and the branch protection of the given branches require (#1423), from GitHub, or `undefined` when GitHub could not be
 * asked about one of them: no GitHub push remote, no `gh`, no access, no answer in time, a branch it does not know. It asks the repository the project pushes to, by
 * its owner and its name (never `{owner}/{repo}`), with the two reads the pull-request-ready gate makes: the rules that apply to the branch, then its classic protection.
 * A branch that requires nothing gives no name; a read that fails gives `undefined` for all of them, because a list that misses a branch says nothing.
 */
export async function readRequiredChecks(params: { cwd: string; branches: readonly string[]; gh?: GhRunner; git?: GitRunner; env?: NodeJS.ProcessEnv }): Promise<string[] | undefined> {
  const repository = await readPushRepository(params.cwd, params.git, params.env)
  if (repository === null) return undefined
  const gh = params.gh ?? ghIn(params.cwd)
  const target = `repos/${repository.owner}/${repository.repo}`
  const names = new Set<string>()
  try {
    for (const branch of params.branches) {
      const encoded = encodeURIComponent(branch)
      const rules = await gh([
        'api',
        '--hostname',
        repository.host,
        '--paginate',
        `${target}/rules/branches/${encoded}?per_page=100`,
        '--jq',
        '.[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // [])[] | .context'
      ])
      const classic = await gh([
        'api',
        '--hostname',
        repository.host,
        `${target}/branches/${encoded}`,
        '--jq',
        '(.protection.required_status_checks // {}) as $required | if (($required.checks // []) | length) > 0 then ($required.checks[] | .context) else (($required.contexts // [])[]) end'
      ])
      for (const line of `${rules}\n${classic}`.split('\n')) if (line.trim() !== '') names.add(line.trim())
    }
  } catch {
    return undefined
  }
  return [...names]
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

/**
 * What is known about the repository and this computer, for a placement. Never throws and never waits longer than `VISIBILITY_TIMEOUT_MS`.
 * With `repository` (a repository the caller already read, or `null` for a push remote that is not a GitHub one), the push remote is not read again: GitHub is
 * asked about that repository, or nothing is asked for `null`.
 */
export async function readRepositoryFacts(params: {
  cwd: string
  gh?: GhRunner
  git?: GitRunner
  env?: NodeJS.ProcessEnv
  platform?: string
  arch?: string
  repository?: GithubRepository | null
}): Promise<RepositoryFacts> {
  const visibility = params.repository === undefined ? await readVisibility(params.cwd, params.gh, params.git, params.env) : await readVisibilityOf(params.repository, params.gh ?? ghIn(params.cwd))
  const localPlatform = localPlatformOf(params.platform, params.arch)
  return { ...(visibility !== undefined ? { visibility } : {}), source: visibility !== undefined ? 'github' : 'unknown', ...(localPlatform !== undefined ? { localPlatform } : {}) }
}

/** The part of the facts a constraint reads. */
export function contextOf(facts: RepositoryFacts | undefined): PlacementContext {
  if (facts === undefined) return {}
  return {
    visibilityAsked: true,
    ...(facts.visibility !== undefined ? { visibility: facts.visibility } : {}),
    ...(facts.localPlatform !== undefined ? { localPlatform: facts.localPlatform } : {})
  }
}
