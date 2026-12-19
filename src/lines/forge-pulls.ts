import { isPlainBranchName } from './rewrite'
import { ghApiIn, ghTimeoutFor, type GhApi, type GithubRepository } from './protection'
import { redact } from './git-call'

/**
 * What the lines write to a pull request on the forge (#1439, FR-LINES-008; reused by `line land`, #1440): the base branch of an open pull request.
 *
 * It goes through `gh pr edit`, on the repository of origin named with `--repo` (never the `{owner}/{repo}` that `gh` would resolve from the
 * checkout, which can point at an upstream from a fork), and **reads the base back**: only what the forge confirms is reported as done. The forge is
 * asked for the pull request first, so that a pull request that is closed, merged or already on its base is told apart from one that was changed.
 */

export type RetargetResult =
  /** `changed` is false when the pull request was on `base` already: nothing was written. */
  | { ok: true; changed: boolean; base: string }
  /** `refused`: a rule of this function said no before the forge was asked to change anything. `failed`: the forge or `gh` did not do it. */
  | { ok: false; kind: 'refused' | 'failed'; message: string }

export interface RetargetOptions {
  /** The repository the pull request is in, as origin names it. */
  repository: GithubRepository
  /** Branches a pull request is never retargeted to (the release branch: a delivery goes to a line, never straight to a release). */
  forbidden?: readonly string[]
  /** `gh`, bounded and run in the project; the real one by default. */
  gh?: GhApi
  projectRoot?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

interface PullRequestView {
  state: string
  baseRefName: string
  isCrossRepository: boolean
}

const slug = (repository: GithubRepository): string => `${repository.owner}/${repository.repo}`

function parseView(output: string): PullRequestView | null {
  try {
    const parsed: unknown = JSON.parse(output)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { state, baseRefName, isCrossRepository } = parsed as Record<string, unknown>
    if (typeof state !== 'string' || typeof baseRefName !== 'string' || baseRefName === '') return null
    return { state, baseRefName, isCrossRepository: isCrossRepository === true }
  } catch {
    return null
  }
}

const reason = (error: unknown): string =>
  redact(
    (error instanceof Error ? error.message : String(error))
      .split('\n')
      .find((line) => line.trim() !== '')
      ?.trim() ?? 'gh failed'
  )

/**
 * Retargets pull request `number` to `base`. The pull request must be open; a base that is not a plain branch name, or that the caller forbids, is
 * refused before `gh` runs. Idempotent: a pull request already on `base` answers `changed: false`. `gh` is asked for the pull request twice, before and after,
 * and the answer of the second is what decides.
 */
export async function retargetPullRequest(number: number, base: string, options: RetargetOptions): Promise<RetargetResult> {
  if (!Number.isInteger(number) || number < 1) return { ok: false, kind: 'refused', message: `${number} is not the number of a pull request.` }
  if (!isPlainBranchName(base)) return { ok: false, kind: 'refused', message: `${JSON.stringify(base)} is not a branch name a pull request may be retargeted to.` }
  if ((options.forbidden ?? []).includes(base)) return { ok: false, kind: 'refused', message: `${base} is the release branch: a pull request is never retargeted straight to it.` }

  const gh = options.gh ?? ghApiIn(options.projectRoot ?? process.cwd(), { ...(options.env ?? process.env), GH_PROMPT_DISABLED: '1' }, ghTimeoutFor(options.timeoutMs ?? 0))
  const repo = slug(options.repository)
  const view = async (): Promise<PullRequestView | null> => parseView(await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'state,baseRefName,isCrossRepository']))

  let before: PullRequestView | null
  try {
    before = await view()
  } catch (error) {
    return { ok: false, kind: 'failed', message: `pull request #${number} could not be read: ${reason(error)}` }
  }
  if (before === null) return { ok: false, kind: 'failed', message: `pull request #${number} could not be read: the forge answered something that is not a pull request.` }
  if (before.state !== 'OPEN') return { ok: false, kind: 'refused', message: `pull request #${number} is ${before.state.toLowerCase()}, not open: its base is not changed.` }
  if (before.isCrossRepository) return { ok: false, kind: 'refused', message: `pull request #${number} comes from a fork: its base is not changed from here.` }
  if (before.baseRefName === base) return { ok: true, changed: false, base }

  try {
    await gh(['pr', 'edit', String(number), '--repo', repo, '--base', base])
  } catch (error) {
    return { ok: false, kind: 'failed', message: `pull request #${number} was not retargeted to ${base}: ${reason(error)}` }
  }
  let after: PullRequestView | null
  try {
    after = await view()
  } catch (error) {
    return { ok: false, kind: 'failed', message: `pull request #${number} was asked to go to ${base}, but its base could not be read back: ${reason(error)}` }
  }
  if (after === null || after.baseRefName !== base) {
    return { ok: false, kind: 'failed', message: `pull request #${number} was asked to go to ${base}, but the forge says its base is ${after?.baseRefName ?? 'unknown'}.` }
  }
  return { ok: true, changed: true, base }
}
