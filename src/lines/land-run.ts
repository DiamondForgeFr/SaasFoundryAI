import chalk from 'chalk'

import { assertGitBranchName } from '../run'
import { LINES_REMOTE, readBranches } from './branches'
import { memoisedMilestoneSource } from './create'
import { fetchBranches, originSha, originUrls } from './cut'
import { findLandingPulls, listPullsInto, openLandingPullRequest, readDeletionRules, readPushRules, retargetPullRequest, type ForgeOptions, type ForgePull } from './forge-pulls'
import { NETWORK_BOUNDS, runGit, splitLines } from './git-call'
import {
  checkLandingOrder,
  judgeLanding,
  landCommand,
  landingText,
  lineLandRefusal,
  mergedPullOfLine,
  planLandTarget,
  type Landing,
  type LandingFacts,
  type LandingPull,
  type LandTarget,
  type LineLandPlan,
  type LineLandRefusal,
  type LineLandRequest
} from './land'
import { renderLandOutcome, renderLandPlan, renderLandRefusal, type LandStepResult } from './land-render'
import { workflowCliMilestoneSource, type MilestoneSource } from './milestones'
import { firstGithubRepository, ghApiIn, ghTimeoutFor, readProtection, type GhApi } from './protection'
import { plainText } from './render'
import { readLines, workingBranchOf } from './resolve'
import {
  MIN_GIT_FOR_PUBLISH,
  deleteBranchOnOrigin,
  gitIsAtLeast,
  gitVersion,
  isAncestor,
  isShallowClone,
  openRewriteSession,
  pruneStaleRewrites,
  readWorktrees,
  replayCount,
  resolveDefaultBranch,
  rewritePolicyFor,
  rewriteRefusalOf
} from './rewrite'
import { readLineSettings, readReleasePattern } from './settings'
import { undeclareStream } from './stream-declare'

/**
 * `sf workflow line land` (#1440, FR-LINES-009): brings a milestone line, or a stream, onto the working branch, in two runs with the developer's merge between
 * them. **It never merges, and it never writes the working branch**: a ruleset of the repository makes a pull request the only way onto it.
 *
 * - **Run 1**, the line is on origin and not on the working branch: a final update of the line on the working branch (a rebase, or a merge when `workflow.lines.sync`
 *   is `merge`), pushed with a lease from a scratch repository; then the draft landing pull request is opened, or found, and the command stops, naming the method
 *   (`workflow.lines.land`) the developer merges it with.
 * - **Run 2**, the line is on the working branch (ancestry, else every patch of it, else the pull request that was merged had this tip as its head): the open pull
 *   requests into the line are retargeted to the working branch, one by one and read back, and only then the line is deleted, under a lease on the commit that was
 *   checked, so that a commit pushed after the merge is never deleted. A stream is removed from `workflow.lines.streams` of this checkout, uncommitted.
 * - **Run 3**, the line is gone and a merged landing pull request put it on the working branch: `already`.
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when what the run had to do is done or already done, the pull request waits for the merge, or the run was a dry run;
 * `2` when a rule refused it and nothing was changed (`LINE_LAND_REFUSALS`); `1` for a misuse, when it could not tell, when the final update conflicts, or when a step
 * failed after another succeeded: the report says what is in place, and the same command finishes the rest.
 *
 * Nothing is changed before the plan is printed, and `--dry-run` stops there. The reads are the same either way, `git fetch --prune origin` included: it moves only the
 * remote-tracking refs of this clone.
 */

export interface LineLandRunOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`. */
  manifest: unknown
  request: LineLandRequest
  /** A ticket named in the title of the landing pull request; none is required. */
  ticket?: string
  dryRun: boolean
  timeoutMs: number
}

export interface LineLandDeps {
  env?: NodeJS.ProcessEnv
  out?: (text: string) => void
  err?: (text: string) => void
  /** `gh`, for the pull requests and the rules of the repository; the real `gh` by default. */
  gh?: GhApi
  /** The milestones, as the ticket tool answers them; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
  /** Where the scratch repository is made; the temporary directory of the machine by default. */
  tempRoot?: string
  /** Called right before a push of the final update runs, with the branches it names: a spec uses it to move origin under a lease. */
  beforePush?: (branches: string[]) => void
  /** Called right before the line is deleted on origin, with its name: a spec uses it to move the line under the lease. */
  beforeDelete?: (branch: string) => void
}

const short = (sha: string): string => sha.slice(0, 7)

const plural = (count: number, one: string, many: string = `${one}s`): string => `${count} ${count === 1 ? one : many}`

const toLandingPull = (pull: ForgePull): LandingPull => ({ number: pull.number, title: pull.title, draft: pull.draft, headSha: pull.headSha, mergeSha: pull.mergeSha, url: pull.url })

/** How many parents a commit has, `null` when git cannot tell. */
function parentCount(projectRoot: string, sha: string, git: { env: NodeJS.ProcessEnv }): number | null {
  const run = runGit(projectRoot, ['rev-list', '--parents', '-n', '1', sha], git)
  if (run.status !== 0) return null
  const [first] = splitLines(run.stdout)
  return first === undefined ? null : first.split(' ').length - 1
}

/** A merge commit on the first-parent chain of the working branch that has the tip of the line as its second parent, `null` when there is none. */
function mergeCommitOf(projectRoot: string, lineTip: string, workTip: string, git: { env: NodeJS.ProcessEnv }): string | null {
  const run = runGit(projectRoot, ['rev-list', '--first-parent', '--merges', '--parents', `${lineTip}..${workTip}`], git)
  if (run.status !== 0) return null
  for (const entry of splitLines(run.stdout)) {
    const [sha, ...parents] = entry.split(' ')
    if (parents[1] === lineTip) return sha
  }
  return null
}

/** The commit a branch of this clone is at, `null` when this clone has no such branch. */
function localTipOf(projectRoot: string, branch: string, git: { env: NodeJS.ProcessEnv }): string | null {
  const run = runGit(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], git)
  const sha = run.status === 0 ? run.stdout.trim() : ''
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

/** What origin says a branch is at right now (`git ls-remote`, not what this clone fetched earlier): its commit, `null` when it is gone, or what went wrong. */
function liveTipOf(projectRoot: string, branch: string, git: { env: NodeJS.ProcessEnv }): { ok: true; sha: string | null } | { ok: false; error: string } {
  const ref = `refs/heads/${branch}`
  const run = runGit(projectRoot, ['ls-remote', LINES_REMOTE, ref], { ...git, bounds: NETWORK_BOUNDS })
  if (run.status !== 0) return { ok: false, error: `git could not ask ${LINES_REMOTE} where ${branch} is (git ls-remote ${LINES_REMOTE} ${ref} exited with ${run.status ?? 'a signal'})` }
  const answer = splitLines(run.stdout).find((entry) => entry.split(/\s+/)[1] === ref)
  const sha = answer === undefined ? null : answer.split(/\s+/)[0]
  return { ok: true, sha: sha !== null && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null }
}

/**
 * What git says about the line and the pull requests that were opened for it: the facts `judgeLanding` decides on. `ownTip` is the tip of the line as it stands
 * (on origin, else in this clone when it was never published): the merged pull request that counts is the newest one that landed a line of this name **and is
 * not older than this line**, which `mergedPullOfLine` tells.
 */
function readFacts(projectRoot: string, git: { env: NodeJS.ProcessEnv }, lineTip: string | null, ownTip: string | null, workTip: string, pulls: ForgePull[]): LandingFacts {
  const open = pulls.find((pull) => pull.state === 'OPEN') ?? null
  const mergedPull = mergedPullOfLine(
    pulls.filter((pull) => pull.state === 'MERGED' && pull.mergeSha !== null),
    ownTip,
    (older, newer) => isAncestor(projectRoot, older, newer, git)
  )
  const merged: LandingFacts['merged'] =
    mergedPull === null || mergedPull.mergeSha === null
      ? null
      : {
          pull: toLandingPull(mergedPull),
          headInLine: lineTip === null ? null : mergedPull.headSha === lineTip ? true : isAncestor(projectRoot, mergedPull.headSha, lineTip, git),
          onWorking: isAncestor(projectRoot, mergedPull.mergeSha, workTip, git),
          mergeParents: parentCount(projectRoot, mergedPull.mergeSha, git)
        }
  if (lineTip === null) return { lineTip, workTip, contained: null, tipOnWorking: null, missing: null, mergeCommit: null, open: open === null ? null : toLandingPull(open), merged }
  const tipOnWorking = lineTip === workTip ? true : isAncestor(projectRoot, lineTip, workTip, git)
  const contained = lineTip === workTip ? true : isAncestor(projectRoot, workTip, lineTip, git)
  const missing = tipOnWorking === true ? 0 : replayCount(projectRoot, workTip, lineTip, git)
  return {
    lineTip,
    workTip,
    contained,
    tipOnWorking,
    missing,
    mergeCommit: tipOnWorking === true && lineTip !== workTip ? mergeCommitOf(projectRoot, lineTip, workTip, git) : null,
    open: open === null ? null : toLandingPull(open),
    merged
  }
}

/** What the plan says of the line, in a sentence. */
function lineTextOf(landing: Landing, facts: LandingFacts, working: string): string {
  switch (landing.phase) {
    case 'prepare':
      if (facts.missing === 0 && facts.tipOnWorking === false) {
        return `every patch of the line is on ${working} already, but no merged pull request landed it (cherry-picked by hand?): a landing pull request is opened, and the developer merges or closes it`
      }
      return `${plural(facts.missing ?? 0, 'commit')} to land (by content); ${facts.contained === false ? `${working} has commits the line does not hold yet` : `${working} is in the line already`}`
    case 'landed':
      return `on ${working} already (${landing.method.replace('-', ' ')})`
    case 'gone-landed':
      return `gone from origin; landed by #${landing.mergedBy.number}`
    case 'moved-after-merge':
      return `grew after the merge of #${landing.mergedBy.number}`
    case 'gone':
      return 'gone from origin'
    default:
      return 'not known'
  }
}

/** Whether the release branch is merged back into the working branch (D5): what shipped is in the line the working branch is landing on. */
function releaseSyncState(projectRoot: string, git: { env: NodeJS.ProcessEnv }, releaseBranch: string, working: string, workTip: string): { ok: true } | { ok: false; refusal: LineLandRefusal } {
  if (releaseBranch === '' || releaseBranch === working) return { ok: true }
  const release = originSha(projectRoot, releaseBranch, git)
  if (!release.ok) return { ok: true }
  const ancestor = isAncestor(projectRoot, release.sha, workTip, git)
  if (ancestor === true) return { ok: true }
  const missing = ancestor === null ? null : replayCount(projectRoot, workTip, release.sha, git)
  if (missing === 0) return { ok: true }
  if (missing === null) {
    return {
      ok: false,
      refusal: lineLandRefusal(
        'release-sync-unknown',
        `git could not tell whether ${releaseBranch} is merged back into ${working}.`,
        'Run git fetch origin, then run the command again; if it still cannot tell, check by hand that the sync-back pull request is merged.'
      )
    }
  }
  return {
    ok: false,
    refusal: lineLandRefusal(
      'release-not-synced',
      `${releaseBranch} has ${plural(missing, 'commit')} that ${working} does not have: the release that shipped is not merged back, and the final update of the line must sit on what shipped.`,
      `Merge the sync-back pull request (${releaseBranch} into ${working}, with a merge commit), then run the command again.`
    )
  }
}

/**
 * The order of the lines once the line is gone, from a fresh read; `null` when it cannot be read. The landed line is left out whatever this clone still has of it (a
 * local branch of the same name is the developer's to delete), and the working branch carries its milestone: that is what the landing made of it.
 */
async function orderAfter(projectRoot: string, manifest: unknown, source: MilestoneSource, env: NodeJS.ProcessEnv, target: LandTarget): Promise<string | null> {
  try {
    const read = await readLines({ projectRoot, manifest, network: true, fetch: false, milestoneSource: source, env, distances: false })
    if (!read.ok) return null
    const lines = read.report.lines.filter((line) => line.kind !== 'release' && line.branch !== target.branch)
    if (lines.length === 0) return null
    const text = lines.map((line) => (line.kind === 'working' && target.version !== null ? `${line.branch} (${target.version})` : line.branch)).join(' → ')
    return `The lines are now: ${text}. Bring the next one current with sf workflow line sync.`
  } catch {
    return null
  }
}

/** Runs the command, and returns the exit code. */
export async function runLineLand(options: LineLandRunOptions, deps: LineLandDeps = {}): Promise<number> {
  const { projectRoot, manifest, request, ticket, dryRun, timeoutMs } = options
  const env = deps.env ?? process.env
  const out = deps.out ?? ((text: string) => console.log(text))
  const err = deps.err ?? ((text: string) => console.error(text))
  const git = { env }
  const fail = (message: string): number => {
    err(chalk.red(`\n❌ ${plainText(message)}\n`))
    return 1
  }
  const refuse = (refusal: LineLandRefusal): number => {
    err(renderLandRefusal(refusal))
    return refusal.exit
  }

  const settings = readLineSettings(manifest).settings
  const landMode = settings.land
  const syncMode = settings.sync

  // ---- what this clone can do: bringing the commits of a rewrite into this clone needs git 2.29, and a cut history cannot be rewritten
  const version = gitVersion(projectRoot, git)
  if (!gitIsAtLeast(version, MIN_GIT_FOR_PUBLISH)) {
    const found = version === null ? 'not found' : `${version.major}.${version.minor}.${version.patch}`
    return refuse(
      lineLandRefusal(
        'git-too-old',
        `land needs git ${MIN_GIT_FOR_PUBLISH.major}.${MIN_GIT_FOR_PUBLISH.minor} or later (git fetch --no-write-fetch-head, which brings the new commits into this clone); this machine has ${found}.`,
        'Update git, then run the command again.'
      )
    )
  }
  if (isShallowClone(projectRoot, git) === true) {
    return refuse(lineLandRefusal('shallow-clone', 'This clone is shallow: a landing needs the whole history of the lines.', 'Run git fetch --unshallow, then run the command again.'))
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
  if (report.sources.branches.remote === null) return fail('This repository has no remote called origin: a line is landed from what origin has. Add the remote, then run the command again.')
  const fetchIssue = report.issues.find((issue) => issue.code === 'fetch-failed')
  if (fetchIssue !== undefined) return fail(`${fetchIssue.message} ${fetchIssue.remediation}`)

  const branches = readBranches(projectRoot, { env })
  if (!branches.ok) return fail(`Cannot read the branches: ${branches.error}`)
  const workingBranch = workingBranchOf(manifest)
  const releasePattern = readReleasePattern(manifest).pattern

  // ---- the line the request stands for; the rules of the release order are checked once it is known that the landing is still to be prepared (once the developer
  // merged it, a release line cut since, or a milestone closed since, is no reason to leave the line)
  const planned = planLandTarget(request, { report, refs: branches.read.refs, settings, releasePattern, workingBranch })
  if (!planned.ok) return refuse(planned.refusal)
  let plan: LineLandPlan = planned.plan
  let { target } = plan
  try {
    assertGitBranchName(target.branch)
  } catch {
    return fail(`${JSON.stringify(target.branch)} is not a branch name git accepts: check workflow.branchNaming in .saasfoundry.json.`)
  }

  const defaultBranch = resolveDefaultBranch(projectRoot, git)
  if (defaultBranch === null) {
    return refuse(
      lineLandRefusal(
        'default-branch-unknown',
        'Neither this clone (refs/remotes/origin/HEAD) nor origin (git ls-remote --symref origin HEAD) says which branch is the default branch of origin, and a landing never writes it.',
        'Run git remote set-head origin --auto, then run the command again.'
      )
    )
  }
  const policy = rewritePolicyFor(manifest, { defaultBranch, rewritable: [target.branch] })
  const refused = rewriteRefusalOf(target.branch, policy)
  if (refused !== null) return fail(`A landing never rewrites or deletes ${plainText(target.branch)}: ${refused.message}`)

  const working = originSha(projectRoot, workingBranch, git)
  if (!working.ok) return fail(working.error)
  const workTip = working.sha

  // ---- the forge: a landing is a pull request, and the repository is the one origin names
  const repository = firstGithubRepository(originUrls(projectRoot, git), env)
  if (repository === null) {
    return refuse(
      lineLandRefusal(
        'forge-unread',
        'origin is not a repository of GitHub this command can read: a landing is a pull request, and the pull requests of the line cannot be read or opened.',
        `Land it by hand: update ${target.branch} on ${workingBranch}, open a pull request from it into ${workingBranch}, merge it, retarget the pull requests that go into it, then delete the branch.`
      )
    )
  }
  const forge: ForgeOptions = { repository, gh: deps.gh ?? ghApiIn(projectRoot, { ...env, GH_PROMPT_DISABLED: '1' }, ghTimeoutFor(timeoutMs)), projectRoot, env, timeoutMs }
  const repositoryName = `${repository.owner}/${repository.repo}`

  const found = await findLandingPulls(target.branch, workingBranch, forge)
  if (!found.ok) {
    return refuse(
      lineLandRefusal(
        'forge-unread',
        `The pull requests of ${target.branch} could not be read (${found.detail}), so it cannot be told whether it landed.`,
        'Fix the call to the forge (the detail above), then run the command again.'
      )
    )
  }

  let lineTip: string | null = null
  if (plan.onOrigin) {
    const tip = originSha(projectRoot, target.branch, git)
    if (!tip.ok) return fail(tip.error)
    lineTip = tip.sha
  }
  // a line that was never published is judged on the tip it has in this clone: a pull request merged for an older line of the same name is not its
  const ownTip = lineTip ?? (plan.localOnly ? localTipOf(projectRoot, target.branch, git) : null)
  const facts = readFacts(projectRoot, git, lineTip, ownTip, workTip, found.value)
  const landing = judgeLanding(facts, landMode)

  if (landing.phase === 'unknown') {
    return refuse(lineLandRefusal('ancestry-unknown', `It cannot be told where the landing of ${target.branch} stands: ${landing.reason}`, 'Run git fetch origin, then run the command again.'))
  }
  if (landing.phase === 'moved-after-merge') {
    return refuse(
      lineLandRefusal(
        'moved-after-merge',
        `${target.branch} has ${plural(facts.missing ?? 0, 'commit')} that ${workingBranch} does not have, pushed after the merge of #${landing.mergedBy.number}: deleting the line would lose them.`,
        `Land them with a pull request of their own (gh pr create --base ${workingBranch} --head ${target.branch}), then run the command again; or, if they are not wanted, delete the branch by hand.`
      )
    )
  }
  if (landing.phase === 'gone') {
    return refuse(
      plan.localOnly
        ? lineLandRefusal(
            'line-not-on-origin',
            `"${target.branch}" exists in this clone only: origin has no such line, and no merged pull request landed it.`,
            `Publish it (git push -u origin ${target.branch}), then run the command again.`
          )
        : lineLandRefusal(
            'line-not-on-origin',
            `"${target.branch}" is not on origin, and no merged pull request landed it on ${workingBranch}: there is nothing to land.`,
            `Check the name (sf workflow line list), or cut the line first (sf workflow line create ${target.kind === 'stream' ? `--stream ${target.stream?.name ?? ''}` : `--milestone ${target.version ?? ''}`}).`
          )
    )
  }

  // ---- what stands in the way of a landing that is still to be prepared: the order of the releases, an open release line, a stream with work in flight
  if (landing.phase === 'prepare') {
    const milestones = await source.list('open')
    const ordered = checkLandingOrder(plan, { report, milestones, refs: branches.read.refs, settings, releasePattern, workingBranch })
    if (!ordered.ok) return refuse(ordered.refusal)
    plan = ordered.plan
    target = plan.target
  }

  // ---- what the forge says about the pull requests into the line, and the rules that apply to it
  const warnings: string[] = [...plan.warnings]
  let into: ForgePull[] = []
  if (landing.phase !== 'gone-landed') {
    const listed = await listPullsInto(target.branch, forge)
    if (!listed.ok) {
      return refuse(
        lineLandRefusal(
          'forge-unread',
          `The pull requests into ${target.branch} could not be read (${listed.detail}), so they cannot be retargeted.`,
          'Fix the call to the forge (the detail above), then run the command again.'
        )
      )
    }
    into = listed.value
    const deletion = await readDeletionRules(target.branch, forge)
    if (deletion.ok && deletion.value.length > 0) {
      const names = deletion.value.map((rule) => (rule.rulesetId === null ? 'a ruleset' : `ruleset ${rule.rulesetId}`) + (rule.source === null ? '' : ` of ${rule.source}`))
      return refuse(
        lineLandRefusal(
          'deletion-refused',
          `${target.branch} cannot be deleted: ${names.join(', ')} forbids deleting it, and the landing ends with its deletion.`,
          'Ask an administrator of the repository to let the line be deleted (or to exclude it from the rule), then run the command again.'
        )
      )
    }
    if (!deletion.ok) warnings.push(`The rules that apply to ${target.branch} were not read (${deletion.detail}): origin refuses the deletion if a rule forbids it.`)
  }

  // ---- the final update: what the line needs to sit on the working branch, and what protects the line from it
  const update = landing.phase === 'prepare' && landing.update
  if (landing.phase === 'prepare') {
    const synced = releaseSyncState(projectRoot, git, policy.releaseBranch, workingBranch, workTip)
    if (!synced.ok) return refuse(synced.refusal)
    if (update && syncMode === 'rebase') {
      try {
        const protection = await readProtection({
          api: forge.gh!,
          repository,
          branch: target.branch,
          kind: target.kind === 'stream' ? 'stream' : 'milestone',
          settings,
          releasePattern,
          workingBranch
        })
        if (protection.blockedBy.length > 0) {
          const names = protection.blockedBy.map((rule) => (rule.name === null ? 'a ruleset' : `ruleset "${rule.name}"`) + (rule.id === null ? '' : ` (id ${rule.id})`))
          return refuse(
            lineLandRefusal(
              'protection-refuses',
              `${target.branch} refuses a force push (${names.join(', ')}), and the final update rebases it.`,
              `Ask an administrator of the repository to let the line accept a force push with a lease, or set workflow.lines.sync to merge in .saasfoundry.json so that the final update is a merge.`
            )
          )
        }
        const unknown = protection.blocking ?? protection.readError?.summary ?? null
        if (unknown !== null) warnings.push(`What protects ${target.branch} was not read (${unknown}): origin refuses the push if a rule says no.`)
      } catch (error) {
        warnings.push(`What protects ${target.branch} was not read (${error instanceof Error ? error.message : String(error)}): origin refuses the push if a rule says no.`)
      }
    } else if (update) {
      // sync: merge: the final update is a plain push of a merge commit, which a rule that restricts updates, wants a pull request, or wants a linear history refuses
      const rules = await readPushRules(target.branch, forge)
      if (rules.ok && rules.value.length > 0) {
        const names = rules.value.map((rule) => `${rule.rulesetId === null ? 'a ruleset' : `ruleset ${rule.rulesetId}`}${rule.source === null ? '' : ` of ${rule.source}`}: ${rule.type}`)
        return refuse(
          lineLandRefusal(
            'protection-refuses',
            `${target.branch} refuses the push of the final update (${names.join(', ')}), and ${workingBranch} is merged into it with a push.`,
            `Ask an administrator of the repository to let the line accept a push of a merge commit (or to exclude it from the rule), or merge ${workingBranch} into ${target.branch} through a pull request, then run the command again.`
          )
        )
      }
      if (!rules.ok) warnings.push(`The rules that apply to ${target.branch} were not read (${rules.detail}): origin refuses the push if a rule says no.`)
    }
  }
  if (landing.phase === 'landed') warnings.push(...landing.warnings)
  if (landing.phase === 'landed' && facts.open !== null) {
    warnings.push(`The pull request #${facts.open.number} (${facts.open.title}) is still open: GitHub closes it when the line is deleted.`)
  }

  // ---- the plan, before anything is done
  const rerun = landCommand(target)
  const mergeNumber = landing.phase === 'prepare' && landing.open !== null ? String(landing.open.number) : '<number>'
  const steps = stepsOf({ landing, target, working: workingBranch, lineTip, workTip, update, syncMode, landMode, into, rerun, mergeNumber })
  out(
    renderLandPlan({
      target,
      working: workingBranch,
      repository: repositoryName,
      landMode,
      syncMode,
      lineTip,
      workTip,
      lineText: lineTextOf(landing, facts, workingBranch),
      updateText:
        landing.phase !== 'prepare' || !update
          ? null
          : syncMode === 'rebase'
            ? `rebase of ${target.branch} on ${workingBranch} @ ${short(workTip)} (workflow.lines.sync: rebase); merge commits of the line are flattened; pushed with --no-verify, which starts the CI of the line`
            : `${workingBranch} @ ${short(workTip)} merged into ${target.branch} (workflow.lines.sync: merge), pushed as a fast-forward`,
      into: into.map((pull) => ({ number: pull.number, title: pull.title, draft: pull.draft })),
      steps,
      warnings
    })
  )
  if (dryRun) {
    out('Dry run: nothing was rebased, merged, pushed, opened, retargeted or deleted.\n')
    return 0
  }

  // ---- run 3: the line is gone, and a merged pull request landed it
  const results: LandStepResult[] = []
  const notes: string[] = []
  if (landing.phase === 'gone-landed') {
    results.push({ step: 'delete', state: 'already', detail: `${target.branch} is not on origin: the pull request #${landing.mergedBy.number} landed it` })
    await removeStream(projectRoot, target, workingBranch, results, notes)
    out(
      renderLandOutcome({
        branch: target.branch,
        working: workingBranch,
        results,
        waiting: null,
        landed: true,
        how: `by the merge of #${landing.mergedBy.number}`,
        warnings,
        notes,
        order: null,
        rerun
      })
    )
    return results.some((result) => result.state === 'failed') ? 1 : 0
  }

  // ---- run 1: the line is brought onto the working branch and the landing pull request is opened
  if (landing.phase === 'prepare') {
    let tip = lineTip!
    if (update) {
      pruneStaleRewrites(projectRoot, { env, tempRoot: deps.tempRoot })
      const opened = openRewriteSession({ projectRoot, env, policy, tempRoot: deps.tempRoot, beforePush: deps.beforePush })
      if (!opened.ok) return fail(opened.error)
      const session = opened.session
      try {
        const seeded = session.seed(target.branch, lineTip!)
        if (!seeded.ok) return fail(seeded.message)
        if (syncMode === 'rebase') {
          const rebased = session.rebase({ branch: target.branch, onto: workTip, updateRefs: false })
          if (rebased.kind === 'conflict') {
            results.push({ step: 'update', state: 'failed', detail: `${target.branch} conflicts when replayed onto ${workingBranch}: ${rebased.files.join(', ') || 'see the commit'}` })
            notes.push(
              `Nothing was pushed. Resolve it by hand: check out ${target.branch} in a worktree, run git rebase origin/${workingBranch}, push it with git push --force-with-lease=${target.branch}:${short(lineTip!)} origin HEAD:${target.branch}, then run ${rerun} again.`
            )
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          if (rebased.kind === 'failed') {
            results.push({ step: 'update', state: 'failed', detail: `${target.branch} could not be rebased onto ${workingBranch}: ${rebased.message}` })
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          tip = rebased.tip
          const pushed = tip === lineTip ? { ok: true as const } : session.pushLeases([{ branch: target.branch, sha: tip, expected: lineTip! }])
          if (!pushed.ok) {
            results.push({
              step: 'update',
              state: 'failed',
              detail:
                pushed.kind === 'lease'
                  ? `${target.branch} moved on origin since it was read, and nothing was pushed (${pushed.message}): run the command again.`
                  : `the push of ${target.branch} was refused (${pushed.message}): nothing was pushed, and a rerun tries again.`
            })
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          results.push({ step: 'update', state: 'done', detail: `${target.branch} rebased onto ${workingBranch} @ ${short(workTip)} and pushed with a lease on ${short(lineTip!)}` })
        } else {
          const merged = session.merge({ branch: target.branch, from: workTip, message: `Merge ${workingBranch} into ${target.branch} (sf workflow line land)` })
          if (merged.kind === 'conflict') {
            results.push({ step: 'update', state: 'failed', detail: `${target.branch} conflicts when ${workingBranch} is merged into it: ${merged.files.join(', ') || 'see the commit'}` })
            notes.push(`Nothing was pushed. Resolve it by hand: merge origin/${workingBranch} into ${target.branch} in a worktree and push it, then run ${rerun} again.`)
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          if (merged.kind === 'failed') {
            results.push({ step: 'update', state: 'failed', detail: `${workingBranch} could not be merged into ${target.branch}: ${merged.message}` })
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          tip = merged.tip
          const pushed = merged.changed ? session.pushFastForward([{ branch: target.branch, sha: tip, expected: lineTip! }]) : { ok: true as const }
          if (!pushed.ok) {
            results.push({ step: 'update', state: 'failed', detail: `the push of ${target.branch} was refused (${pushed.message}): nothing was pushed, and a rerun tries again.` })
            out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
            return 1
          }
          results.push({
            step: 'update',
            state: merged.changed ? 'done' : 'already',
            detail: merged.changed ? `${workingBranch} @ ${short(workTip)} merged into ${target.branch} and pushed` : `${target.branch} holds ${workingBranch} already`
          })
        }
      } finally {
        session.close()
      }
      if (tip !== lineTip) {
        const fetched = fetchBranches(projectRoot, [target.branch], git)
        if (!fetched.ok) warnings.push(`${target.branch} was pushed, and this clone could not fetch it (${fetched.error}): run git fetch origin.`)
      }
    } else {
      results.push({ step: 'update', state: 'already', detail: `${target.branch} holds ${workingBranch} @ ${short(workTip)} already` })
    }

    // the landing pull request: found when one is open, opened otherwise
    let pull: { number: number; url: string } | null = landing.open === null ? null : { number: landing.open.number, url: landing.open.url }
    if (pull !== null) {
      results.push({ step: 'pull request', state: 'already', detail: `#${pull.number} is open` })
    } else {
      const text = landingText({
        line: target.branch,
        working: workingBranch,
        what: target.kind === 'stream' ? `the stream ${target.stream?.name ?? target.branch}` : `the milestone line ${target.version ?? target.branch}`,
        mode: landMode,
        ticket
      })
      const created = await openLandingPullRequest({ line: target.branch, working: workingBranch, title: text.title, body: text.body }, forge)
      if (!created.ok) {
        results.push({ step: 'pull request', state: 'failed', detail: created.message })
        out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
        return 1
      }
      pull = { number: created.number, url: created.url }
      results.push({ step: 'pull request', state: 'done', detail: `#${created.number} opened as a draft${created.draft ? '' : ' (the forge did not say it is a draft: check it)'}` })
    }
    out(
      renderLandOutcome({
        branch: target.branch,
        working: workingBranch,
        results,
        waiting: { number: pull.number, url: pull.url, mode: landMode, working: workingBranch },
        landed: false,
        how: null,
        warnings,
        notes,
        order: null,
        rerun
      })
    )
    return 0
  }

  // ---- run 2: the line is on the working branch: the pull requests into it are retargeted, and only then is it deleted
  // what was checked is what origin has now: a line that was pushed to since (the landing was judged on the commit that was read) is left as it is, before any
  // pull request is moved, so that a retarget is never done for a deletion that will not happen
  const live = liveTipOf(projectRoot, target.branch, git)
  if (!live.ok || live.sha !== lineTip) {
    results.push({
      step: 'retarget',
      state: 'failed',
      detail: !live.ok
        ? `${live.error}: no pull request was moved, and the line was not deleted.`
        : live.sha === null
          ? `${target.branch} is gone from origin since it was read: no pull request was moved. Run the command again.`
          : `${target.branch} moved on origin since it was checked (${short(lineTip!)} to ${short(live.sha)}): no pull request was moved, and the line was not deleted. Run the command again.`
    })
    results.push({ step: 'delete', state: 'skipped', detail: `not attempted: the line is not the one that was checked` })
    out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
    return 1
  }

  let retargetFailed = false
  let retargeted = 0
  const handled = new Set<number>()
  let pending = into
  for (let round = 0; ; round++) {
    for (const pull of pending.filter((entry) => !handled.has(entry.number))) {
      handled.add(pull.number)
      const moved = await retargetPullRequest(pull.number, workingBranch, { ...forge, forbidden: policy.releaseBranch === '' ? [] : [policy.releaseBranch] })
      if (moved.ok) {
        if (moved.changed) retargeted++
        results.push({
          step: 'retarget',
          state: moved.changed ? 'done' : 'already',
          detail: `#${pull.number} ${moved.changed ? `goes to ${workingBranch} now: rebase its branch on ${workingBranch}` : `was on ${workingBranch} already`}`
        })
      } else {
        retargetFailed = true
        results.push({ step: 'retarget', state: 'failed', detail: moved.message })
      }
    }
    if (retargetFailed) break
    // the pull requests are read once more, right before the deletion: one that was opened into the line since the first read is moved with the others
    const again = await listPullsInto(target.branch, forge)
    if (!again.ok) {
      retargetFailed = true
      results.push({ step: 'retarget', state: 'failed', detail: `the pull requests into ${target.branch} could not be read again before its deletion (${again.detail})` })
      break
    }
    pending = again.value
    if (pending.every((entry) => handled.has(entry.number))) break
    if (round === 4) {
      retargetFailed = true
      results.push({ step: 'retarget', state: 'failed', detail: `pull requests keep being opened into ${target.branch}: it is not deleted while they do` })
      break
    }
  }
  const notUndone = (): void => {
    if (retargeted > 0)
      notes.push(
        `The ${plural(retargeted, 'retarget')} above ${retargeted === 1 ? 'is' : 'are'} not undone: ${retargeted === 1 ? 'that pull request stays' : 'those pull requests stay'} on ${workingBranch}.`
      )
  }
  if (retargetFailed) {
    results.push({ step: 'delete', state: 'skipped', detail: `not attempted: a pull request that still goes into ${target.branch} would be closed by its deletion` })
    notUndone()
    out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
    return 1
  }

  const deleted = deleteBranchOnOrigin(projectRoot, { branch: target.branch, expected: lineTip! }, policy, { env, beforePush: deps.beforeDelete })
  if (!deleted.ok) {
    results.push({
      step: 'delete',
      state: 'failed',
      detail:
        deleted.kind === 'lease'
          ? `${target.branch} moved on origin since it was checked, and was not deleted (${deleted.message}): run the command again.`
          : `${target.branch} was not deleted (${deleted.message}): a rerun tries again.`
    })
    notUndone()
    out(renderLandOutcome({ branch: target.branch, working: workingBranch, results, waiting: null, landed: false, how: null, warnings, notes, order: null, rerun }))
    return 1
  }
  results.push({ step: 'delete', state: 'done', detail: `${target.branch} deleted on origin, with a lease on ${short(lineTip!)}` })
  // the deletion went to the URL of origin, not to the remote: this clone still has its copy of the line, which is dropped here
  const dropped = runGit(projectRoot, ['update-ref', '-d', `refs/remotes/origin/${target.branch}`], git)
  if (dropped.status !== 0) warnings.push(`origin/${target.branch} is still in this clone: run git fetch --prune origin.`)
  const checkedOut = readWorktrees(projectRoot, git)?.find((worktree) => worktree.branch === target.branch)
  if (checkedOut !== undefined) notes.push(`${target.branch} is checked out in ${checkedOut.path}: that checkout is left as it is, and is yours to remove.`)
  else if (branches.read.refs.some((ref) => ref.name === target.branch && ref.where.includes('local')))
    notes.push(`Your local ${target.branch} is left as it is: delete it with git branch -d ${target.branch} once you no longer need it.`)
  await removeStream(projectRoot, target, workingBranch, results, notes)

  const order = await orderAfter(projectRoot, manifest, source, env, target)
  out(
    renderLandOutcome({
      branch: target.branch,
      working: workingBranch,
      results,
      waiting: null,
      landed: true,
      how: landing.method === 'already-on-working' ? 'on the working branch already' : `by ${landing.method.replace('-', ' ')}${landing.mergedBy === null ? '' : ` (#${landing.mergedBy.number})`}`,
      warnings,
      notes,
      order,
      rerun
    })
  )
  return results.some((result) => result.state === 'failed') ? 1 : 0
}

/** A stream that landed is removed from the manifest of this checkout, uncommitted (D10): an entry whose branch is gone is reported by `line list` for good. */
async function removeStream(projectRoot: string, target: LandTarget, working: string, results: LandStepResult[], notes: string[]): Promise<void> {
  if (target.kind !== 'stream' || target.stream === null) return
  const removed = await undeclareStream(projectRoot, target.stream.name)
  if (removed.state === 'removed') {
    results.push({ step: 'manifest', state: 'done', detail: `${target.stream.name} removed from workflow.lines.streams` })
    notes.push(`The stream is removed from .saasfoundry.json of this checkout, and not committed: format the file with your formatter, then send it to ${working} through a pull request.`)
  } else if (removed.state === 'absent') {
    results.push({ step: 'manifest', state: 'already', detail: `${target.stream.name} is not declared in workflow.lines.streams` })
  } else {
    results.push({ step: 'manifest', state: 'failed', detail: removed.message ?? 'the manifest could not be written' })
  }
}

/** The numbered steps of the plan, in the words of the phase the landing is in. */
function stepsOf(input: {
  landing: Landing
  target: LandTarget
  working: string
  lineTip: string | null
  workTip: string
  update: boolean
  syncMode: 'rebase' | 'merge'
  landMode: 'merge' | 'rebase'
  into: ForgePull[]
  rerun: string
  mergeNumber: string
}): string[] {
  const { landing, target, working, lineTip, update, syncMode, landMode, into, rerun, mergeNumber } = input
  const steps: string[] = []
  if (landing.phase === 'prepare') {
    if (update && lineTip !== null) {
      steps.push(
        syncMode === 'rebase'
          ? `rebase ${target.branch} on ${working}, push --force-with-lease=refs/heads/${target.branch}:${short(lineTip)}`
          : `merge ${working} into ${target.branch}, push it as a fast-forward (a lease on ${short(lineTip)})`
      )
    }
    steps.push(
      landing.open === null ? `open the landing pull request ${target.branch} -> ${working} (draft, closes no ticket)` : `the landing pull request #${landing.open.number} is open: nothing to open`
    )
    steps.push(`you: run the local pipeline on ${target.branch}, take the pull request out of draft, merge it with gh pr merge ${mergeNumber} ${landMode === 'merge' ? '--merge' : '--rebase'}`)
    steps.push(`run ${rerun} again: it checks the merge, retargets the pull requests into ${target.branch}, and deletes ${target.branch}`)
    return steps
  }
  if (landing.phase === 'landed') {
    if (into.length > 0) steps.push(`retarget ${into.map((pull) => `#${pull.number}`).join(', ')} to ${working}, each read back`)
    steps.push(`delete ${target.branch} on origin, with a lease on ${lineTip === null ? 'its tip' : short(lineTip)} (the commit that was checked)`)
  } else {
    steps.push(`${target.branch} is not on origin: nothing to retarget or delete`)
  }
  if (target.kind === 'stream') steps.push(`remove ${target.stream?.name ?? 'the stream'} from workflow.lines.streams of this checkout (not committed)`)
  return steps
}
