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

// ---- the landing of a line (#1440) ---------------------------------------------------------------------------------------------------

/**
 * What `sf workflow line land` asks of the forge: the pull requests of a line, the landing pull request it opens, and the rules that apply to the branch of the
 * line. The repository is the one origin names, passed explicitly (`--repo`, `repos/<owner>/<repo>`), never the `{owner}/{repo}` of the checkout. **Nothing
 * here merges**: there is no call that reaches a merge endpoint, and the pull request is opened as a draft.
 */

export interface ForgeOptions {
  /** The repository the pull requests are in, as origin names it. */
  repository: GithubRepository
  /** `gh`, bounded and run in the project; the real one by default. */
  gh?: GhApi
  projectRoot?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export const FORGE_PULL_STATES = ['OPEN', 'MERGED', 'CLOSED'] as const

/** A pull request as `gh pr list` shows it with `FORGE_PULL_FIELDS`. */
export interface ForgePull {
  number: number
  /** Written by whoever opened it: it reaches a terminal only through `plainText`. */
  title: string
  state: (typeof FORGE_PULL_STATES)[number]
  draft: boolean
  crossRepository: boolean
  head: string
  base: string
  /** The commit the head was at (for a merged pull request, the commit that was merged). */
  headSha: string
  /** The commit a merge made on the base; `null` when the pull request is not merged. */
  mergeSha: string | null
  url: string
}

export type ForgeRead<T> = { ok: true; value: T } | { ok: false; detail: string }

export const FORGE_PULL_FIELDS = 'number,title,state,isDraft,isCrossRepository,headRefName,baseRefName,headRefOid,mergeCommit,url'

/** Pull requests asked for in one list: the list that comes back full is cut, and what is cut is unknown. */
export const FORGE_LIST_LIMIT = 100

const OBJECT_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})$/

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The pull requests in the output of `gh pr list --json` with `FORGE_PULL_FIELDS`, or what is wrong with it. As strict as the other readers: a shape that is not the contract is a failure. */
export function parseForgePulls(output: string): ForgeRead<ForgePull[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the pull request list is not JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: 'the pull request list is not a JSON array' }
  const pulls: ForgePull[] = []
  for (const [index, entry] of parsed.entries()) {
    const at = `pull request ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { number, title, state, isDraft, isCrossRepository, headRefName, baseRefName, headRefOid, mergeCommit, url } = entry
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return { ok: false, detail: `${at} has no number` }
    if (typeof title !== 'string') return { ok: false, detail: `${at} (#${number}) has no title` }
    if (typeof state !== 'string' || !(FORGE_PULL_STATES as readonly string[]).includes(state)) return { ok: false, detail: `${at} (#${number}) has no state` }
    if (typeof isDraft !== 'boolean') return { ok: false, detail: `${at} (#${number}) does not say whether it is a draft` }
    if (typeof isCrossRepository !== 'boolean') return { ok: false, detail: `${at} (#${number}) does not say whether its head is in a fork` }
    if (typeof headRefName !== 'string' || headRefName === '') return { ok: false, detail: `${at} (#${number}) has no head branch` }
    if (typeof baseRefName !== 'string' || baseRefName === '') return { ok: false, detail: `${at} (#${number}) has no base branch` }
    if (typeof headRefOid !== 'string' || !OBJECT_NAME.test(headRefOid)) return { ok: false, detail: `${at} (#${number}) has no head commit` }
    let mergeSha: string | null = null
    if (mergeCommit !== null && mergeCommit !== undefined) {
      const oid = isRecord(mergeCommit) ? mergeCommit.oid : undefined
      if (typeof oid !== 'string' || !OBJECT_NAME.test(oid)) return { ok: false, detail: `${at} (#${number}) has a merge commit that is not a commit` }
      mergeSha = oid
    }
    if (state === 'MERGED' && mergeSha === null) return { ok: false, detail: `${at} (#${number}) is merged and names no merge commit` }
    pulls.push({
      number,
      title,
      state: state as ForgePull['state'],
      draft: isDraft,
      crossRepository: isCrossRepository,
      head: headRefName,
      base: baseRefName,
      headSha: headRefOid,
      mergeSha,
      url: typeof url === 'string' ? url : ''
    })
  }
  return { ok: true, value: pulls }
}

function ghOf(options: ForgeOptions): GhApi {
  return options.gh ?? ghApiIn(options.projectRoot ?? process.cwd(), { ...(options.env ?? process.env), GH_PROMPT_DISABLED: '1' }, ghTimeoutFor(options.timeoutMs ?? 0))
}

async function listPulls(args: string[], options: ForgeOptions): Promise<ForgeRead<ForgePull[]>> {
  let output: string
  try {
    output = await ghOf(options)(['pr', 'list', '--repo', slug(options.repository), ...args, '--limit', String(FORGE_LIST_LIMIT + 1), '--json', FORGE_PULL_FIELDS])
  } catch (error) {
    return { ok: false, detail: reason(error) }
  }
  const parsed = parseForgePulls(output)
  if (!parsed.ok) return parsed
  // a list that reached its limit holds the newest pull requests only: what is missing from it is not known to be absent
  if (parsed.value.length > FORGE_LIST_LIMIT) return { ok: false, detail: `more than ${FORGE_LIST_LIMIT} pull requests answer, and the list is cut` }
  return parsed
}

/** The open pull requests whose base is `base` (the line), every repository's heads included: one of a fork cannot be retargeted from here, and the caller says so. */
export function listPullsInto(base: string, options: ForgeOptions): Promise<ForgeRead<ForgePull[]>> {
  if (!isPlainBranchName(base)) return Promise.resolve({ ok: false, detail: `${JSON.stringify(base)} is not a branch name` })
  return listPulls(['--state', 'open', '--base', base], options)
}

/**
 * The landing pull requests of a line: every state, from `line` into `working`, in this repository (a pull request from a fork that happens to share the branch
 * name is not one). Newest first by number.
 */
export async function findLandingPulls(line: string, working: string, options: ForgeOptions): Promise<ForgeRead<ForgePull[]>> {
  if (!isPlainBranchName(line) || !isPlainBranchName(working)) return { ok: false, detail: 'a branch of the landing is not a plain branch name' }
  const found = await listPulls(['--state', 'all', '--head', line, '--base', working], options)
  if (!found.ok) return found
  const own = found.value.filter((pull) => !pull.crossRepository && pull.head === line && pull.base === working)
  return { ok: true, value: own.sort((a, b) => b.number - a.number) }
}

export type OpenedPull = { ok: true; number: number; url: string; draft: boolean } | { ok: false; message: string }

/**
 * Opens the landing pull request, as a draft, through the REST API of the repository origin names. The title and the body are the caller's (`landingText`): none of
 * them is taken from the forge, and the body holds no closing keyword. The answer is read back: a pull request that the forge opened but did not answer for is
 * reported as failed, and the rerun finds it by its branches rather than opening a second one.
 */
export async function openLandingPullRequest(input: { line: string; working: string; title: string; body: string }, options: ForgeOptions): Promise<OpenedPull> {
  const { line, working, title, body } = input
  if (!isPlainBranchName(line) || !isPlainBranchName(working)) return { ok: false, message: 'a branch of the landing is not a plain branch name' }
  const { repository } = options
  let output: string
  try {
    output = await ghOf(options)(
      ['api', '--hostname', repository.host, '--method', 'POST', `repos/${repository.owner}/${repository.repo}/pulls`, '--input', '-'],
      JSON.stringify({ title, head: line, base: working, body, draft: true })
    )
  } catch (error) {
    return { ok: false, message: `the pull request was not opened: ${reason(error)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, message: 'the forge answered something that is not a pull request: look for it on the forge before running the command again' }
  }
  if (!isRecord(parsed) || typeof parsed.number !== 'number' || !Number.isInteger(parsed.number) || parsed.number < 1) {
    return { ok: false, message: 'the forge answered something that is not a pull request: look for it on the forge before running the command again' }
  }
  return { ok: true, number: parsed.number, url: typeof parsed.html_url === 'string' ? parsed.html_url : '', draft: parsed.draft === true }
}

/** A rule that forbids deleting a branch, as the forge says it applies to it. */
export interface DeletionRule {
  rulesetId: number | null
  /** Where the ruleset comes from (a repository or an organization), as the forge words it. */
  source: string | null
}

/** A rule that refuses a plain push to a branch (one that is no force push), as the forge says it applies to it. */
export interface PushRule extends DeletionRule {
  /** The kind of the rule, as the forge names it (`update`, `pull_request`, `required_linear_history`). */
  type: string
}

/** The rules of the forge that refuse a push that only adds commits to a branch: restricting updates, wanting a pull request, wanting a linear history (a merge commit is none). */
export const PUSH_REFUSING_RULES = ['update', 'pull_request', 'required_linear_history'] as const

/** The rules of the forge that apply to the branch `branch` and forbid deleting it, whoever set them (`line land` refuses before it pushes anything when one does). */
export async function readDeletionRules(branch: string, options: ForgeOptions): Promise<ForgeRead<DeletionRule[]>> {
  const read = await readRulesOf(branch, ['deletion'], options)
  return read.ok ? { ok: true, value: read.value.map(({ rulesetId, source }): DeletionRule => ({ rulesetId, source })) } : read
}

/** The rules of the forge that apply to the branch `branch` and refuse a push that only adds commits to it (`line land` refuses before it merges the working branch into a line). */
export async function readPushRules(branch: string, options: ForgeOptions): Promise<ForgeRead<PushRule[]>> {
  return readRulesOf(branch, PUSH_REFUSING_RULES, options)
}

async function readRulesOf(branch: string, types: readonly string[], options: ForgeOptions): Promise<ForgeRead<PushRule[]>> {
  if (!isPlainBranchName(branch)) return { ok: false, detail: `${JSON.stringify(branch)} is not a branch name` }
  const { repository } = options
  let output: string
  try {
    output = await ghOf(options)(['api', '--hostname', repository.host, `repos/${repository.owner}/${repository.repo}/rules/branches/${encodeURIComponent(branch)}`])
  } catch (error) {
    return { ok: false, detail: reason(error) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the rules of the branch are not JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: 'the rules of the branch are not a JSON array' }
  const rules = parsed
    .filter(isRecord)
    .filter((rule) => typeof rule.type === 'string' && types.includes(rule.type))
    .map(
      (rule): PushRule => ({
        type: String(rule.type),
        rulesetId: typeof rule.ruleset_id === 'number' ? rule.ruleset_id : null,
        source: typeof rule.ruleset_source === 'string' ? rule.ruleset_source : null
      })
    )
  return { ok: true, value: rules }
}
