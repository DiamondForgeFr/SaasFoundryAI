import chalk from 'chalk'

import type { SaaSFoundryManifest } from '../types'
import { memoisedMilestoneSource } from './create'
import { fetchBranches, originSha, originUrls } from './cut'
import { lineBefore, readDistance } from './distance'
import { runGit } from './git-call'
import { workflowCliMilestoneSource, type MilestoneSource } from './milestones'
import { firstGithubRepository, ghApiIn, ghTimeoutFor, readProtection, type GhApi } from './protection'
import { ghPullRequestSource, unsupportedPullRequestSource, type PullRequestRead, type PullRequestSource } from './pull-requests'
import { plainText } from './render'
import { readLines } from './resolve'
import {
  MIN_GIT_FOR_PUBLISH,
  MIN_GIT_FOR_UPDATE_REFS,
  forkPointOf,
  gitIsAtLeast,
  gitVersion,
  independentOf,
  isAncestor,
  isShallowClone,
  openRewriteSession,
  pruneStaleRewrites,
  readWorktrees,
  replayCount,
  resolveDefaultBranch,
  rewritePolicyFor,
  rewriteRefusalOf,
  ticketBranchMatcher,
  type LeasePush,
  type PushResult,
  type RewriteSession
} from './rewrite'
import { readLineSettings } from './settings'
import { lineSyncRefusal, planLineSync, ticketChains, type LineProtectionFact, type LineSyncInput, type LineSyncPlan, type LineSyncRefusal, type LineSyncStep, type SyncTicket } from './sync'
import { renderSyncOutcome, renderSyncPlan, renderSyncRefusal, type SyncLeftTicket, type SyncPushed, type SyncStepResult } from './sync-render'

/**
 * `sf workflow line sync` (#1438, FR-LINES-007): reads everything, prints what it is about to rewrite, then brings each line onto the line
 * before it, nearest first, one push per line.
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when every line is on its line before (synced now, or already) or the run was a dry run that
 * could go ahead; `2` when a rule stopped it: a refusal of the planner (`LINE_SYNC_REFUSALS`), or **a conflict**, with what was already
 * pushed in this run listed, or when **a ticket branch conflicted** and was left for the person (the line and the other branches were pushed,
 * the cascade went on); `1` for a misuse, when it could not tell, or when a step failed (a push refused, a lease lost): the report says
 * what is in place, and a rerun continues from there.
 *
 * Nothing is rewritten before the plan is printed, and `--dry-run` stops there. The reads are the same either way, `git fetch --prune origin`
 * included: it moves only the remote-tracking refs of this clone.
 */

export interface LineSyncRunOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`. */
  manifest: unknown
  dryRun: boolean
  timeoutMs: number
}

export interface LineSyncDeps {
  env?: NodeJS.ProcessEnv
  out?: (text: string) => void
  err?: (text: string) => void
  /** `gh api`, for the rules that protect the lines; the real `gh` by default. */
  gh?: GhApi
  /** The milestones, as the ticket tool answers them; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
  /** The open pull requests; `gh pr list` for a GitHub project by default. */
  pullRequestSource?: PullRequestSource
  /** Where the scratch repository is made; the temporary directory of the machine by default. */
  tempRoot?: string
  /** Called right before a push runs, with the branches it names: a spec uses it to move origin under a lease. */
  beforePush?: (branches: string[]) => void
}

/** Runs the command, and returns the exit code. */
export async function runLineSync(options: LineSyncRunOptions, deps: LineSyncDeps = {}): Promise<number> {
  const { projectRoot, manifest, dryRun, timeoutMs } = options
  const env = deps.env ?? process.env
  const out = deps.out ?? ((text: string) => console.log(text))
  const err = deps.err ?? ((text: string) => console.error(text))
  const git = { env }
  const fail = (message: string): number => {
    err(chalk.red(`\n❌ ${plainText(message)}\n`))
    return 1
  }
  const refuse = (refusal: LineSyncRefusal): number => {
    err(renderSyncRefusal(refusal))
    return refusal.exit
  }

  const settings = readLineSettings(manifest).settings
  const mode = settings.sync

  // ---- what this clone can do: --update-refs needs git 2.38, bringing the commits into this clone git 2.29 (merge mode too), and a cut history cannot be rewritten
  const version = gitVersion(projectRoot, git)
  const found = version === null ? 'not found' : `${version.major}.${version.minor}.${version.patch}`
  if (mode === 'rebase' && !gitIsAtLeast(version, MIN_GIT_FOR_UPDATE_REFS)) {
    return refuse(
      lineSyncRefusal(
        'git-too-old',
        `sync: rebase needs git ${MIN_GIT_FOR_UPDATE_REFS.major}.${MIN_GIT_FOR_UPDATE_REFS.minor} or later (git rebase --update-refs); this machine has ${found}.`,
        'Update git, or set workflow.lines.sync to merge in .saasfoundry.json.'
      )
    )
  }
  if (!gitIsAtLeast(version, MIN_GIT_FOR_PUBLISH)) {
    return refuse(
      lineSyncRefusal(
        'git-too-old',
        `sync needs git ${MIN_GIT_FOR_PUBLISH.major}.${MIN_GIT_FOR_PUBLISH.minor} or later (git fetch --no-write-fetch-head, which brings the new commits into this clone); this machine has ${found}.`,
        'Update git, then run the command again.'
      )
    )
  }
  if (isShallowClone(projectRoot, git) === true) {
    return refuse(lineSyncRefusal('shallow-clone', 'This clone is shallow: a rewrite needs the whole history of the lines.', 'Run git fetch --unshallow, then run the command again.'))
  }

  // ---- what there is to read: the lines, from a fetch of origin and one answer of the ticket tool
  const source = memoisedMilestoneSource(deps.milestoneSource ?? workflowCliMilestoneSource(projectRoot, { env, timeoutMs }))
  let read: Awaited<ReturnType<typeof readLines>>
  try {
    read = await readLines({ projectRoot, manifest, network: true, fetch: true, milestoneSource: source, env, distances: false })
  } catch (error) {
    read = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!read.ok) return fail(`Cannot read the lines: ${read.error}`)
  const { report } = read
  if (report.sources.branches.remote === null)
    return fail('This repository has no remote called origin: lines are kept current on origin, from what origin has. Add the remote, then run the command again.')
  const fetchIssue = report.issues.find((issue) => issue.code === 'fetch-failed')
  if (fetchIssue !== undefined) return fail(`${fetchIssue.message} ${fetchIssue.remediation}`)

  // ---- the commits origin has, as of that fetch
  const tips = new Map<string, string>()
  for (const line of report.lines) {
    if (!line.where.includes('origin')) continue
    const found = originSha(projectRoot, line.branch, git)
    if (found.ok) tips.set(line.branch, found.sha)
  }
  const lineIndex = new Map(report.lines.map((line, index) => [line.branch, index]))
  const contained = new Map<string, boolean | null>()
  const replays = new Map<string, number | null>()
  const workingLine = report.lines.find((line) => line.kind === 'working')
  const toWrite = report.lines.filter((line) => line.kind === 'milestone' || line.kind === 'stream')
  for (const line of toWrite) {
    const beforeIndex = lineBefore(report.lines, lineIndex.get(line.branch) ?? 0)
    const before = beforeIndex === null ? null : report.lines[beforeIndex].branch
    const beforeTip = before === null ? undefined : tips.get(before)
    const tip = tips.get(line.branch)
    if (beforeTip === undefined || tip === undefined) continue
    contained.set(line.branch, isAncestor(projectRoot, beforeTip, tip, git))
    replays.set(line.branch, replayCount(projectRoot, beforeTip, tip, git))
  }
  const releaseLine = report.lines.find((line) => line.kind === 'release')
  let releaseMissing: number | null = null
  if (releaseLine !== undefined && workingLine !== undefined && tips.has(releaseLine.branch) && tips.has(workingLine.branch)) {
    const distance = await readDistance(projectRoot, `refs/remotes/origin/${workingLine.branch}`, `refs/remotes/origin/${releaseLine.branch}`, env)
    releaseMissing = distance === null ? null : distance.ahead
  }

  // ---- the open pull requests, whose heads follow their line: read in rebase mode whenever there is a line to keep, never in merge mode (no ticket branch is touched).
  // A line that is about to move takes its tickets along; a line that is already current may still have tickets on commits it no longer holds
  const needsRewrite = toWrite.some((line) => contained.get(line.branch) !== true)
  let pullRequests: PullRequestRead | null = null
  const restacks = new Map<string, string>()
  if (mode === 'rebase' && toWrite.length > 0) {
    const manifestTool = (manifest as SaaSFoundryManifest | undefined)?.workflow?.tool
    const pullSource =
      deps.pullRequestSource ??
      (manifestTool === 'github-projects'
        ? ghPullRequestSource(projectRoot, { env, timeoutMs })
        : unsupportedPullRequestSource(`the ticket tool of the project (${manifestTool ?? 'none'}) has no pull request list; only GitHub Projects does`))
    pullRequests = await pullSource.listOpen()
    if (pullRequests.ok) {
      const chains = ticketChains(pullRequests.pullRequests, new Set(toWrite.map((line) => line.branch)))
      for (const pr of pullRequests.pullRequests) {
        const chain = chains.get(pr.head)
        if (chain === undefined || pr.crossRepository) continue
        if (!tips.has(pr.head)) {
          const known = originSha(projectRoot, pr.head, git)
          if (known.ok) tips.set(pr.head, known.sha)
        }
        // a ticket branch of a line that is already current: built on a commit the rewritten line does not hold (found by the reflog of the line)?
        const lineTip = tips.get(chain.line)
        const headTip = tips.get(pr.head)
        if (contained.get(chain.line) !== true || lineTip === undefined || headTip === undefined || isAncestor(projectRoot, lineTip, headTip, git) === true) continue
        const forkedAt = forkPointOf(projectRoot, `refs/remotes/origin/${chain.line}`, headTip, git)
        if (forkedAt !== null && isAncestor(projectRoot, forkedAt, lineTip, git) === false) restacks.set(pr.head, forkedAt)
      }
    }
  }

  // a ticket branch that is checked out somewhere is somebody's work in progress: not knowing where the branches are checked out refuses
  const listed = readWorktrees(projectRoot, git)
  if (listed === null && mode === 'rebase' && (needsRewrite || restacks.size > 0)) {
    return refuse(
      lineSyncRefusal(
        'worktrees-unknown',
        'git could not list the worktrees of this clone, so a ticket branch that is checked out cannot be told from one that is free.',
        'Run git worktree list to see why, then run the command again.'
      )
    )
  }
  const worktrees = listed ?? []
  // the default branch of origin is never rewritten: this clone's own record of it, else what origin says. Neither: a rewrite does not start
  // (checked below, once the plan says whether there is one), because the deny-list would be missing a name it cannot do without
  const defaultBranch = toWrite.length > 0 ? resolveDefaultBranch(projectRoot, git) : null
  const baseInput = { report, mode, tips, contained, replays, releaseMissing, pullRequests, worktrees, restacks, isTicketBranch: ticketBranchMatcher(manifest) }
  const policyBase = rewritePolicyFor(manifest, { defaultBranch, rewritable: [] })
  const planWith = (protection: ReadonlyMap<string, LineProtectionFact>) => planLineSync({ ...baseInput, policy: policyBase, protection } satisfies LineSyncInput)

  // ---- what protects the lines about to be rewritten: a rule that refuses a force push stops a rebased line before it is touched
  let planned = planWith(new Map())
  const protectionWarnings: string[] = []
  if (planned.ok && mode === 'rebase') {
    const protection = new Map<string, LineProtectionFact>()
    const repository = firstGithubRepository(originUrls(projectRoot, git), env)
    const moving = planned.plan.steps.filter((step) => step.action === 'rebase')
    if (moving.length > 0 && repository === null)
      protectionWarnings.push('origin is not a repository of GitHub this command can read: what protects the lines was not read, and origin refuses the push if a rule says no.')
    if (repository !== null && moving.length > 0) {
      // the repository and its rulesets are the same for every line: they are read once, whatever the number of lines that move (a failed read too)
      const api = memoisedReads(deps.gh ?? ghApiIn(projectRoot, env, ghTimeoutFor(timeoutMs)))
      for (const step of moving) {
        const line = report.lines[lineIndex.get(step.line) ?? 0]
        try {
          const found = await readProtection({
            api,
            repository,
            branch: step.line,
            kind: line.kind === 'stream' ? 'stream' : 'milestone',
            settings,
            releasePattern: policyBase.releasePattern,
            workingBranch: policyBase.workingBranch
          })
          const names = found.blockedBy.map((rule) => (rule.name === null ? 'a ruleset' : `ruleset "${rule.name}"`) + (rule.id === null ? '' : ` (id ${rule.id})`))
          const ours = found.actions.filter((action) => action.type === 'delete').map((action) => `ruleset "${action.name}" (ours, left from sync: merge)`)
          const refuses = [...names, ...ours]
          protection.set(step.line, {
            refuses: refuses.length > 0 ? refuses.join(', ') : null,
            unknown: found.blocking ?? found.readError?.summary ?? found.warnings.find((warning) => warning.startsWith('The rules that apply to')) ?? null
          })
        } catch (error) {
          protection.set(step.line, { refuses: null, unknown: error instanceof Error ? error.message : String(error) })
        }
      }
      planned = planWith(protection)
    }
  }
  if (!planned.ok) return refuse(planned.refusal)
  const plan: LineSyncPlan = { ...planned.plan, warnings: [...protectionWarnings, ...planned.plan.warnings] }
  if (plan.rewrites.length > 0 && defaultBranch === null) {
    return refuse(
      lineSyncRefusal(
        'default-branch-unknown',
        'Neither this clone (refs/remotes/origin/HEAD) nor origin (git ls-remote --symref origin HEAD) says which branch is the default branch of origin, and a sync never rewrites it.',
        'Run git remote set-head origin --auto, then run the command again.'
      )
    )
  }

  // ---- the hard invariant, asked again where it is built: every branch the run will push to passes the deny-list, or nothing starts
  const policy = rewritePolicyFor(manifest, { defaultBranch, rewritable: plan.rewrites })
  for (const branch of plan.rewrites) {
    const refusal = rewriteRefusalOf(branch, policy)
    if (refusal !== null) return fail(`A sync never rewrites ${plainText(branch)}: ${refusal.message}`)
  }

  const localNotes = localNotesOf(projectRoot, plan, worktrees, git)
  const repositoryName = firstGithubRepository(originUrls(projectRoot, git), env)
  out(renderSyncPlan({ plan, repository: repositoryName === null ? null : `${repositoryName.owner}/${repositoryName.repo}`, releaseMissing, localNotes }))
  if (dryRun) {
    out('Dry run: nothing was rebased, merged or pushed.\n')
    return 0
  }
  if (plan.rewrites.length === 0) {
    out('Every line is already on the line before it: nothing to do.\n')
    return 0
  }

  // ---- the cascade, one line at a time, in the scratch repository
  pruneStaleRewrites(projectRoot, { env, tempRoot: deps.tempRoot })
  const opened = openRewriteSession({ projectRoot, env, policy, tempRoot: deps.tempRoot, beforePush: deps.beforePush })
  if (!opened.ok) return fail(opened.error)
  const session = opened.session

  const results: SyncStepResult[] = []
  const current = new Map(tips)
  let stopped = false
  let exit = 0
  try {
    for (const step of plan.steps) {
      if (stopped) {
        results.push({ line: step.line, state: 'not-attempted', detail: step.action === 'rebase' || step.action === 'merge' ? 'not tried: an earlier line stopped the cascade' : '', pushed: [] })
        continue
      }
      if (step.action === 'never') {
        results.push({ line: step.line, state: 'never', detail: 'release line, never rewritten', pushed: [] })
        continue
      }
      if (step.action === 'check') {
        results.push({ line: step.line, state: 'checked', detail: 'working branch, never rewritten', pushed: [] })
        continue
      }
      if (step.action === 'already') {
        results.push({ line: step.line, state: 'already', detail: `already on ${step.before ?? 'its line before'}`, pushed: [] })
        continue
      }
      const result =
        step.action === 'restack'
          ? restackStep(step, session, current, projectRoot, git)
          : step.action === 'rebase'
            ? rebaseStep(step, session, current, projectRoot, git)
            : mergeStep(step, session, current)
      results.push(result)
      if (result.state === 'conflict') {
        stopped = true
        exit = 2
      } else if (result.state === 'failed') {
        stopped = true
        exit = 1
      } else if ((result.left ?? []).length > 0 && exit === 0) {
        // the cascade goes on, and a ticket branch that conflicted is still on the old commits of its line: the command says so with its exit code
        exit = 2
      }
    }
  } finally {
    session.close()
  }

  // what origin has now is brought into this clone once, for everything the run pushed (a stop or a failure included): `origin/*` here is what origin has
  const pushedBranches = results.flatMap((result) => result.pushed.map((ref) => ref.branch))
  const notFetched = pushedBranches.length > 0 ? fetchPushed(projectRoot, pushedBranches, git) : []

  out(renderSyncOutcome({ mode, results }))
  if (notFetched.length > 0) err(chalk.yellow(`This clone could not fetch ${plainText(notFetched.join(', '))}: run git fetch origin.\n`))
  const leftBehind = results.flatMap((result) => result.left ?? [])
  if (exit === 2 && results.some((result) => result.state === 'conflict'))
    err(chalk.red(`❌ ${plainText(results.find((result) => result.state === 'conflict')?.detail ?? 'A conflict stopped the sync.')}\n`))
  else if (exit === 2)
    err(
      chalk.red(
        `❌ ${plainText(`${leftBehind.length} ticket branch${leftBehind.length === 1 ? '' : 'es'} conflicted and ${leftBehind.length === 1 ? 'was' : 'were'} left on the old commits of ${leftBehind.length === 1 ? 'its line' : 'their lines'}: ${leftBehind.map((ticket) => ticket.branch).join(', ')}.`)}\n`
      )
    )
  else if (exit === 1) err(chalk.red(`❌ ${plainText(results.find((result) => result.state === 'failed')?.detail ?? 'A step of the sync failed.')}\n`))
  return exit
}

/** A mask of the reads of the GitHub API one run makes: what the first call to a path answers, the others get (a failure too). Writes and anything with flags go through. */
export function memoisedReads(api: GhApi): GhApi {
  const answers = new Map<string, Promise<string>>()
  return (args, input) => {
    const read = input === undefined && args.length === 4 && args[0] === 'api' && !args[3].startsWith('-')
    if (!read) return api(args, input)
    const key = args.join('\u0000')
    const known = answers.get(key)
    if (known !== undefined) return known
    const asked = api(args, input)
    answers.set(key, asked)
    return asked
  }
}

/** What a person should know about this clone, which no rewrite changes: a worktree on a rewritten line, unpushed commits on a local branch of the same name. */
function localNotesOf(projectRoot: string, plan: LineSyncPlan, worktrees: readonly { path: string; branch: string | null }[], git: { env: NodeJS.ProcessEnv }): string[] {
  const notes: string[] = []
  for (const branch of plan.rewrites) {
    const checkedOut = worktrees.find((worktree) => worktree.branch === branch)
    if (checkedOut !== undefined) notes.push(`${branch} is checked out in ${checkedOut.path}: that checkout is not changed, so it still has the old commits until you reset it.`)
    const local = runGit(projectRoot, ['rev-list', '--count', `refs/remotes/origin/${branch}..refs/heads/${branch}`], git)
    const ahead = local.status === 0 ? Number(local.stdout.trim()) : 0
    if (Number.isInteger(ahead) && ahead > 0)
      notes.push(
        `your local ${branch} holds ${ahead} commit${ahead === 1 ? '' : 's'} that origin does not have: it is left as it is, and moving ${ahead === 1 ? 'it' : 'them'} onto the new ${branch} is yours to do.`
      )
  }
  return notes
}

/** Brings origin's copy of each pushed branch into this clone, so that `origin/*` here is what origin has. A failure is a warning: the push is done. */
function fetchPushed(projectRoot: string, branches: string[], git: { env: NodeJS.ProcessEnv }): string[] {
  // one call for the whole push: a line and its tickets are one round trip, not one each
  const fetched = fetchBranches(projectRoot, branches, git)
  return fetched.ok ? [] : [`${branches.join(', ')} (${fetched.error})`]
}

const pushFailure = (result: Extract<PushResult, { ok: false }>, line: string): SyncStepResult => ({
  line,
  state: 'failed',
  detail:
    result.kind === 'lease'
      ? `${line} or a ticket branch moved on origin since it was read, and nothing was pushed (${result.message}): run sf workflow line sync again.`
      : `the push of ${line} was refused (${result.message}): nothing of it was pushed, and a rerun tries again.`,
  pushed: []
})

/** A line that is rebased onto the new line before it, with the ticket branches that follow it, pushed together. */
function rebaseStep(step: LineSyncStep, session: RewriteSession, current: Map<string, string>, projectRoot: string, git: { env: NodeJS.ProcessEnv }): SyncStepResult {
  const line = step.line
  const failed = (detail: string): SyncStepResult => ({ line, state: 'failed', detail, pushed: [] })
  if (step.before === null || step.oldSha === null || step.beforeSha === null) return failed(`${line} has no line before it to be rebased onto.`)
  const beforeNew = current.get(step.before)
  if (beforeNew === undefined) return failed(`${step.before} is not known on origin.`)
  const seeded = session.seed(line, step.oldSha)
  if (!seeded.ok) return failed(seeded.message)

  // the exact form replays what the line has over the old line before; a line that is not built on it is replayed by content (patch id)
  const builtOnOld = beforeNew !== step.beforeSha && isAncestor(projectRoot, step.beforeSha, step.oldSha, git) === true
  const rebased = session.rebase({ branch: line, onto: beforeNew, upstream: builtOnOld ? step.beforeSha : undefined })
  if (rebased.kind === 'conflict') {
    return {
      line,
      state: 'conflict',
      detail: `${line} conflicts when replayed onto ${step.before}: ${rebased.files.join(', ') || 'see the commit'}`,
      pushed: [],
      conflict: { branch: line, onto: step.before, files: rebased.files, commit: rebased.commit, subject: rebased.subject, oldSha: builtOnOld ? step.beforeSha : null }
    }
  }
  if (rebased.kind === 'failed') return failed(`${line} could not be rebased onto ${step.before}: ${rebased.message}`)
  const lineTip = rebased.tip

  // the tickets follow: a ticket that conflicts is left out of the push (and listed), the line and the others are pushed together
  const moved = moveTickets(step, lineTip, session, projectRoot, git)
  if (!moved.ok) return failed(moved.detail)

  const refs: LeasePush[] = [{ branch: line, sha: lineTip, expected: step.oldSha }, ...moved.refs]
  const pushed = session.pushLeases(refs)
  if (!pushed.ok) return pushFailure(pushed, line)

  current.set(line, lineTip)
  const ticketCount = moved.refs.length
  return {
    line,
    state: 'rebased',
    detail: `rebased onto ${step.before}${ticketCount > 0 ? `, with ${ticketCount} ticket branch${ticketCount === 1 ? '' : 'es'}` : ''}${moved.left.length > 0 ? `; ${moved.left.length} left for you (conflict)` : ''}`,
    pushed: refs.map((ref): SyncPushed => ({ branch: ref.branch, from: ref.expected, to: ref.sha })),
    ...(moved.left.length > 0 ? { left: moved.left } : {})
  }
}

/**
 * A line that already holds the line before it, whose ticket branches are built on commits it no longer holds (it was rewritten after they
 * were cut): they are moved onto it, and only they are pushed, each with its lease. The line is not written.
 */
function restackStep(step: LineSyncStep, session: RewriteSession, current: Map<string, string>, projectRoot: string, git: { env: NodeJS.ProcessEnv }): SyncStepResult {
  const line = step.line
  const lineTip = current.get(line) ?? step.oldSha
  if (lineTip === null) return { line, state: 'failed', detail: `${line} is not known on origin.`, pushed: [] }
  const moved = moveTickets({ ...step, oldSha: lineTip }, lineTip, session, projectRoot, git)
  if (!moved.ok) return { line, state: 'failed', detail: moved.detail, pushed: [] }
  if (moved.refs.length > 0) {
    const pushed = session.pushLeases(moved.refs)
    if (!pushed.ok) return pushFailure(pushed, line)
  }
  const count = moved.refs.length
  return {
    line,
    state: count > 0 ? 'restacked' : 'already',
    detail: `already on ${step.before ?? 'its line before'}; ${count} ticket branch${count === 1 ? '' : 'es'} moved onto it${moved.left.length > 0 ? `; ${moved.left.length} left for you (conflict)` : ''}`,
    pushed: moved.refs.map((ref): SyncPushed => ({ branch: ref.branch, from: ref.expected, to: ref.sha })),
    ...(moved.left.length > 0 ? { left: moved.left } : {})
  }
}

type MovedTickets = { ok: true; refs: LeasePush[]; left: SyncLeftTicket[] } | { ok: false; detail: string }

/**
 * Replays the ticket branches of a step onto the new tip of their line, in the scratch repository: the leaves of a stack are replayed and
 * `--update-refs` carries the branches stacked under them; one that shares a commit with a leaf or that the stack did not carry is replayed
 * on its own. A ticket that conflicts is **not** a reason to stop: it is left where it is (a conflict aborts the replay), listed with the
 * command that moves it once the line is on origin, and the others go on. `step.oldSha` is the commit of the line the tickets were built on, unless
 * a ticket says (`builtOn`, a restack).
 */
function moveTickets(step: LineSyncStep, lineTip: string, session: RewriteSession, projectRoot: string, git: { env: NodeJS.ProcessEnv }): MovedTickets {
  const line = step.line
  const tickets = step.tickets
  const oldLine = step.oldSha
  if (oldLine === null) return { ok: false, detail: `${line} is not known on origin.` }
  for (const ticket of tickets) {
    const made = session.seed(ticket.head, ticket.sha)
    if (!made.ok) return { ok: false, detail: made.message }
  }
  // which tickets are leaves of a stack: one call for the lot, not one per pair
  const independent = independentOf(
    projectRoot,
    tickets.map((ticket) => ticket.sha),
    git
  )
  if (independent === null) return { ok: false, detail: `git could not order the ticket branches of ${line} (git merge-base --independent failed): run git fetch origin, then run the command again.` }
  const hasOwnCommits = (ticket: SyncTicket): boolean => isAncestor(projectRoot, ticket.sha, oldLine, git) !== true
  const stackedUnder = (ticket: SyncTicket): boolean => !independent.has(ticket.sha)
  const left: SyncLeftTicket[] = []
  const failures: string[] = []
  const replay = (ticket: SyncTicket): void => {
    const upstream = ticket.builtOn ?? (isAncestor(projectRoot, oldLine, ticket.sha, git) === true ? oldLine : undefined)
    const moved = session.rebase({ branch: ticket.head, onto: lineTip, upstream })
    if (moved.kind === 'conflict') {
      left.push({ pr: ticket.pr, branch: ticket.head, onto: line, files: moved.files, commit: moved.commit, subject: moved.subject, oldSha: upstream ?? null })
    } else if (moved.kind === 'failed') failures.push(`${ticket.head} could not be rebased onto ${line}: ${moved.message}`)
  }
  for (const ticket of tickets) {
    if (!hasOwnCommits(ticket) || stackedUnder(ticket)) continue
    replay(ticket)
    if (failures.length > 0) return { ok: false, detail: failures[0] }
  }
  // a ticket that shares a commit with a leaf, or that the stack did not carry, is replayed on its own (never one that already conflicted)
  for (const ticket of tickets) {
    if (!hasOwnCommits(ticket) || session.tip(ticket.head) !== ticket.sha || left.some((entry) => entry.branch === ticket.head)) continue
    replay(ticket)
    if (failures.length > 0) return { ok: false, detail: failures[0] }
  }

  const refs: LeasePush[] = []
  for (const ticket of tickets) {
    const tip = session.tip(ticket.head)
    if (tip !== null && tip !== ticket.sha && !left.some((entry) => entry.branch === ticket.head)) refs.push({ branch: ticket.head, sha: tip, expected: ticket.sha })
  }
  return { ok: true, refs, left }
}

/** A line that gets a merge commit of the new line before it, pushed as a fast-forward. No ticket branch is touched. */
function mergeStep(step: LineSyncStep, session: RewriteSession, current: Map<string, string>): SyncStepResult {
  const line = step.line
  const failed = (detail: string): SyncStepResult => ({ line, state: 'failed', detail, pushed: [] })
  if (step.before === null || step.oldSha === null) return failed(`${line} has no line before it to merge.`)
  const beforeNew = current.get(step.before)
  if (beforeNew === undefined) return failed(`${step.before} is not known on origin.`)
  const seeded = session.seed(line, step.oldSha)
  if (!seeded.ok) return failed(seeded.message)

  const merged = session.merge({ branch: line, from: beforeNew, message: `Merge ${step.before} into ${line} (sf workflow line sync)` })
  if (merged.kind === 'conflict') {
    return {
      line,
      state: 'conflict',
      detail: `${line} conflicts when ${step.before} is merged into it: ${merged.files.join(', ') || 'see the commit'}`,
      pushed: [],
      conflict: { branch: line, onto: step.before, files: merged.files, commit: merged.commit, subject: merged.subject, oldSha: null }
    }
  }
  if (merged.kind === 'failed') return failed(`${step.before} could not be merged into ${line}: ${merged.message}`)
  if (!merged.changed) {
    current.set(line, merged.tip)
    return { line, state: 'already', detail: `already holds ${step.before}`, pushed: [] }
  }
  const pushed = session.pushFastForward([{ branch: line, sha: merged.tip, expected: step.oldSha }])
  if (!pushed.ok) return pushFailure(pushed, line)
  current.set(line, merged.tip)
  return {
    line,
    state: 'merged',
    detail: `${step.before} merged into it`,
    pushed: [{ branch: line, from: step.oldSha, to: merged.tip }]
  }
}
