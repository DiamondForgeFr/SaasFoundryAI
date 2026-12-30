import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import chalk from 'chalk'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'
import { readBranches } from './branches'
import { memoisedMilestoneSource } from './create'
import { originSha, originUrls } from './cut'
import { retargetPullRequest } from './forge-pulls'
import { workflowCliMilestoneSource, type MilestoneRead, type MilestoneSource } from './milestones'
import {
  conflictRefusal,
  deliveryPatterns,
  LINE_MOVE_REFUSALS,
  moveBranchName,
  planLineMove,
  releaseOrder,
  ticketBranchMatcherOf,
  ticketBranchName,
  type LineMoveInput,
  type LineMovePlan,
  type LineMoveRefusal,
  type LinePresence
} from './move'
import { PRESENCE_TIMEOUT_MS, readPresenceUpTo, readTicketFacts } from './move-facts'
import { fetchPushed, moveGitReads, withBranchWorktree, withDetachedWorktree } from './move-git'
import { renderMoveOutcome, renderMovePlan, renderMoveRefusal, type MoveStepResult } from './move-render'
import { firstGithubRepository, type GhApi } from './protection'
import { plainText } from './render'
import { readLines, workingBranchOf } from './resolve'
import { firstLine, runWorkflowCli } from './run-workflow-cli'
import { MIN_GIT_FOR_PUBLISH, gitIsAtLeast, gitVersion, openRewriteSession, pruneStaleRewrites, resolveDefaultBranch, rewritePolicyFor, type RewriteSession } from './rewrite'
import { readLineSettings, readReleasePattern } from './settings'
import { parseVersionTitle } from './version'
import { showTicket, type TicketKeyStyle } from '../workflow/ticket-key'

/**
 * `sf workflow line move` (#1439, FR-LINES-008): reads the ticket, its pull requests and the lines, prints what it is about to do, then does it, step by step.
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when the ticket is in the milestone and its work is on its way to the line (moved now, or already); `2` when a
 * rule refused it and nothing was changed (a cherry-pick that conflicts is found in a scratch repository before anything is pushed); `1` for a misuse, when it
 * could not tell (and nothing was changed), or when a step failed after an earlier one succeeded: the report then says what is in place, and a rerun finishes the rest.
 *
 * Nothing is changed before the plan is printed, and `--dry-run` stops there. The reads are the same either way, `git fetch --prune origin` included: it moves
 * only this clone's remote-tracking refs, and the cherry-pick is tried in a scratch repository that is thrown away.
 *
 * The one thing it pushes is a new branch, created only if it does not exist (`RewriteSession.pushNewBranch`): no line, no working or release branch and no
 * existing ticket branch is ever written. A pull request is edited through `gh pr edit`, its base read back.
 */

export interface LineMoveRunOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`. */
  manifest: unknown
  /** The number of the ticket, or its key. */
  ticket: string
  /** How the project names a ticket (`workflow.ticketKey`). */
  ticketKey: TicketKeyStyle
  /** The version of the milestone it goes to, as typed. */
  milestone: string
  dryRun: boolean
  timeoutMs: number
}

export interface LineMoveDeps {
  env?: NodeJS.ProcessEnv
  out?: (text: string) => void
  err?: (text: string) => void
  /** `gh`, for the base of a pull request; the real `gh` by default. */
  gh?: GhApi
  /** The milestones, as the ticket tool answers them; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
  /** Where the scratch repository and the worktree are made; the temporary directory of the machine by default. */
  tempRoot?: string
}

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

/** The status a reopened ticket goes to: how the manifest spells AI testing. */
function aiTestingStatus(manifest: unknown): string {
  const workflow = typeof manifest === 'object' && manifest !== null ? (manifest as { workflow?: { statuses?: unknown } }).workflow : undefined
  const statuses = Array.isArray(workflow?.statuses) ? (workflow?.statuses as unknown[]) : []
  for (const status of statuses) {
    const name = typeof status === 'object' && status !== null ? (status as { name?: unknown }).name : status
    if (typeof name === 'string' && name.trim().toLowerCase().replace(/\s+/g, ' ') === 'ai testing') return name
  }
  return 'AI testing'
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Runs the command, and returns the exit code. */
export async function runLineMove(options: LineMoveRunOptions, deps: LineMoveDeps = {}): Promise<number> {
  const { projectRoot, manifest, ticket, dryRun, timeoutMs } = options
  const env = deps.env ?? process.env
  const out = deps.out ?? ((message: string) => console.log(message))
  const err = deps.err ?? ((message: string) => console.error(message))
  const git = { env }
  const fail = (message: string): number => {
    err(chalk.red(`\n❌ ${plainText(message)}\n`))
    return 1
  }
  const refuse = (refusal: LineMoveRefusal): number => {
    err(renderMoveRefusal(refusal))
    return refusal.exit
  }

  const parsedVersion = parseVersionTitle(options.milestone)
  if (parsedVersion === null) return fail(`${JSON.stringify(options.milestone)} is not a version: name the version of the milestone, such as 1.8.0 or v1.8.0.`)
  const rerun = `sf workflow line move ${ticket} ${shellWord(options.milestone)}`

  // ---- what this clone can do: the cherry-pick runs in a scratch repository, which brings its commits into the clone with git fetch --no-write-fetch-head (git 2.29)
  const version = gitVersion(projectRoot, git)
  if (!gitIsAtLeast(version, MIN_GIT_FOR_PUBLISH)) {
    return refuse({
      code: 'unknown',
      exit: LINE_MOVE_REFUSALS.unknown,
      message: `move needs git ${MIN_GIT_FOR_PUBLISH.major}.${MIN_GIT_FOR_PUBLISH.minor} or later (git fetch --no-write-fetch-head); this machine has ${version === null ? 'none' : `${version.major}.${version.minor}.${version.patch}`}.`,
      remediation: 'Update git, then run the command again.'
    })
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
  if (report.sources.branches.remote === null) return fail('This repository has no remote called origin: work is moved on origin, from what origin has. Add the remote, then run the command again.')
  const fetchIssue = report.issues.find((issue) => issue.code === 'fetch-failed')
  if (fetchIssue !== undefined) return fail(`${fetchIssue.message} ${fetchIssue.remediation}`)
  const branches = readBranches(projectRoot, { env })
  if (!branches.ok) return fail(`Cannot read the branches: ${branches.error}`)

  const open: MilestoneRead = await source.list('open')
  const settings = readLineSettings(manifest).settings
  const releasePattern = readReleasePattern(manifest).pattern
  const workingBranch = workingBranchOf(manifest)
  const workflow = typeof manifest === 'object' && manifest !== null ? ((manifest as { workflow?: Record<string, unknown> }).workflow ?? {}) : {}
  const releaseBranch = text(workflow.releaseBranch)
  const prTargetBranch = text(workflow.prTargetBranch) || workingBranch

  // ---- the ticket and its pull requests
  const factsRead = await readTicketFacts(projectRoot, ticket, { env, timeoutMs, ticketKey: options.ticketKey })
  if (!factsRead.ok) {
    if (factsRead.reason === 'unsupported') {
      return refuse({
        code: 'milestones-unsupported',
        exit: LINE_MOVE_REFUSALS['milestones-unsupported'],
        message: `The ticket tool of this project cannot give the facts of ${showTicket(ticket)} (${factsRead.detail}), so there is nothing to move it by.`,
        remediation: factsRead.remediation ?? 'Move the ticket and its work by hand.'
      })
    }
    return fail(`The facts of ${showTicket(ticket)} could not be read: ${factsRead.detail}${factsRead.remediation === undefined ? '' : ` ${factsRead.remediation}`}`)
  }
  const { facts } = factsRead

  // ---- where its merged work is: the earliest line that holds it, by content (work-present). Only asked when there is merged work and no open pull request to go by.
  const order = releaseOrder(report, releaseBranch, branches.read.refs)
  const patterns = deliveryPatterns(manifest)
  const replacementOf = (head: string): boolean => facts.mergedPullRequests.some((merged) => moveBranchName(merged.head, parsedVersion.text) === head)
  const needsPresence = facts.mergedPullRequests.length > 0 && facts.openPullRequests.every((pr) => replacementOf(pr.head))
  let presence: LinePresence[] | null = null
  if (needsPresence) {
    // the merged pull requests were read with the facts: each line is asked about them, and none asks the forge for the list of the repository again
    const holder = mkdtempSync(path.join(deps.tempRoot ?? tmpdir(), 'sf-line-move-facts-'))
    try {
      const mergedFile = path.join(holder, 'merged.json')
      writeFileSync(mergedFile, JSON.stringify(facts.mergedPullRequests))
      presence = await readPresenceUpTo(projectRoot, ticket, order, { env, timeoutMs, mergedFile })
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  }

  // ---- what to do about it
  const gitReads = moveGitReads(projectRoot, git)
  const input: LineMoveInput = {
    version: options.milestone,
    report,
    milestones: open,
    settings,
    workingBranch,
    releaseBranch,
    prTargetBranch,
    releasePattern,
    facts,
    presence,
    refs: branches.read.refs,
    aiTestingStatus: aiTestingStatus(manifest),
    isTicketBranch: ticketBranchMatcherOf(patterns, ticket),
    fallbackBranch: (description) => ticketBranchName(patterns[0], ticket, description),
    git: gitReads
  }
  const planned = planLineMove(input)
  if (!planned.ok) return refuse(planned.refusal)
  const { plan } = planned

  // ---- a move that applies work again is tried first, in a scratch repository: a conflict is found before anything is pushed or written
  let session: RewriteSession | null = null
  let trialSha: string | null = null
  let targetSha: string | null = null
  if (plan.target.line !== null) {
    const tip = originSha(projectRoot, plan.target.line, git)
    if (tip.ok) targetSha = tip.sha
  }
  try {
    if (plan.case === 'cherry-pick' && plan.branch !== null) {
      if (plan.target.line === null || targetSha === null) return fail(`${plan.target.line ?? 'The target line'} is not a commit this clone knows: fetch origin, then run the command again.`)
      pruneStaleRewrites(projectRoot, { tempRoot: deps.tempRoot, env })
      const policy = rewritePolicyFor(manifest, { defaultBranch: resolveDefaultBranch(projectRoot, git), rewritable: [plan.branch.name] })
      const opened = openRewriteSession({ projectRoot, policy, tempRoot: deps.tempRoot, env })
      if (!opened.ok) return fail(opened.error)
      session = opened.session
      if (!plan.branch.exists) {
        const picked = session.cherryPick({ branch: plan.branch.name, onto: targetSha, commits: plan.picks.map((pick) => pick.commit) })
        if (picked.kind === 'conflict')
          return refuse(
            conflictRefusal(
              ticket,
              plan.target.line,
              picked.files,
              plan.picks.map((pick) => pick.commit.slice(0, 7))
            )
          )
        if (picked.kind === 'failed') return fail(`The work of ${showTicket(ticket)} could not be applied on ${plan.target.line}: ${picked.message}`)
        trialSha = picked.tip
      }
    }

    // ---- the plan, before anything is done
    const repository = firstGithubRepository(originUrls(projectRoot, git), env)
    out(renderMovePlan({ plan, repository: repository === null ? null : `${repository.owner}/${repository.repo}`, targetSha, trialSha, dryRun }))
    if (dryRun) {
      out('Dry run: nothing was retargeted, pushed, opened or written.\n')
      return 0
    }
    return await runSteps({ options, plan, session, trialSha, repository, releaseBranch, deps: { env, out, err, gh: deps.gh, tempRoot: deps.tempRoot }, rerun })
  } finally {
    session?.close()
  }
}

interface StepsContext {
  options: LineMoveRunOptions
  plan: LineMovePlan
  session: RewriteSession | null
  trialSha: string | null
  repository: ReturnType<typeof firstGithubRepository>
  releaseBranch: string
  deps: { env: NodeJS.ProcessEnv; out: (text: string) => void; err: (text: string) => void; gh?: GhApi; tempRoot?: string }
  rerun: string
}

/** What the workflow CLI says on a failure, one line: the first line of what it printed on its error output that is no notice, else of its standard output. */
const said = (outcome: Awaited<ReturnType<typeof runWorkflowCli>>): string => {
  if (outcome.kind === 'timeout') return 'the call did not answer in time'
  if (outcome.kind === 'error') return firstLine(outcome.message)
  return firstLine(outcome.stderr.replace(/^Notice: .*$/gm, '')) || firstLine(outcome.stderr) || firstLine(outcome.stdout) || `the call exited with status ${outcome.code ?? 'unknown'}`
}

async function runSteps(context: StepsContext): Promise<number> {
  const { options, plan, session, trialSha, repository, releaseBranch, deps, rerun } = context
  const { ticket, projectRoot, timeoutMs } = options
  const { env } = deps
  const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  // `milestone assign` warns when a pull request still goes into the line of the old milestone: this command moves it, and says what it did itself
  const callEnv = { ...env, SF_WORKFLOW_LINE_MOVE: '1' }
  const call = (args: string[], cwd: string = projectRoot, extra: NodeJS.ProcessEnv = {}) =>
    runWorkflowCli(script, args, { cwd, env: { ...callEnv, ...extra }, timeoutMs: Math.max(timeoutMs, PRESENCE_TIMEOUT_MS), what: `workflow-cli.sh ${args[0]}` })
  // A company-managed Jira project offers no move from Done to AI testing: the adapter goes there by the statuses in between, once the guards let the ticket through (#1580)
  const reopenFrom = (cwd?: string) => call(['update-status', ticket, plan.reopenStatus], cwd, { SF_WORKFLOW_MOVE_BY_STEPS: 'yes' })

  const results: MoveStepResult[] = []
  const warnings: string[] = [...plan.warnings]
  const todo: string[] = []
  let blocked: string | null = null
  const line = plan.target.line

  const retarget = async (): Promise<MoveStepResult> => {
    if (plan.pullRequest === null || line === null) return { id: 'retarget', state: 'skipped', detail: 'there is no pull request to retarget' }
    if (repository === null) return { id: 'retarget', state: 'failed', detail: 'origin is not a repository of GitHub this command can read, so the pull request is not edited from here' }
    const done = await retargetPullRequest(plan.pullRequest.number, line, { repository, forbidden: releaseBranch === '' ? [] : [releaseBranch], projectRoot, env, timeoutMs, gh: deps.gh })
    if (!done.ok) return { id: 'retarget', state: 'failed', detail: done.message }
    return done.changed
      ? { id: 'retarget', state: 'done', detail: `pull request #${plan.pullRequest.number} now goes into ${line} (read back from the forge)` }
      : { id: 'retarget', state: 'already', detail: `pull request #${plan.pullRequest.number} goes into ${line} already` }
  }

  const branch = (): MoveStepResult => {
    if (plan.branch === null || line === null) return { id: 'branch', state: 'skipped', detail: 'no branch to make' }
    if (plan.branch.exists) return { id: 'branch', state: 'already', detail: `${plan.branch.name} is on origin with the work` }
    if (session === null || trialSha === null) return { id: 'branch', state: 'failed', detail: 'there is no commit to push: the cherry-pick was not made' }
    const pushed = session.pushNewBranch({ branch: plan.branch.name, sha: trialSha })
    if (!pushed.ok) {
      if (pushed.kind === 'lease')
        return {
          id: 'branch',
          state: 'failed',
          detail: `${plan.branch.name} was created on origin by someone else meanwhile: nothing was pushed. Run the command again to see whether it holds the work.`
        }
      return { id: 'branch', state: 'failed', detail: pushed.message }
    }
    const fetched = fetchPushed(projectRoot, plan.branch.name, { env })
    if (!fetched.ok) warnings.push(`${plan.branch.name} was created, and this clone could not fetch it (${fetched.error}): run git fetch origin.`)
    return {
      id: 'branch',
      state: 'done',
      detail: `${plan.branch.name} created on origin at ${trialSha.slice(0, 7)}, the work of ${plan.picks.map((pick) => `#${pick.pullRequest}`).join(', ')} cherry-picked onto ${line}`
    }
  }

  /** The commit the new branch is at on origin: the one this run pushed, or the one a rerun finds. */
  const pushedSha = (): string | null => {
    if (trialSha !== null) return trialSha
    if (plan.branch === null) return null
    const found = originSha(projectRoot, plan.branch.name, { env })
    return found.ok ? found.sha : null
  }

  const pullRequest = async (): Promise<MoveStepResult> => {
    if (plan.branch === null || line === null) return { id: 'pull-request', state: 'skipped', detail: 'no pull request to open' }
    if (plan.replacement !== null) return { id: 'pull-request', state: 'already', detail: `pull request #${plan.replacement.number} goes from ${plan.branch.name} into ${line} already` }
    const sha = pushedSha()
    if (sha === null) return { id: 'pull-request', state: 'failed', detail: `${plan.branch.name} is not a commit this clone knows: fetch origin, then run the command again` }
    const opened = await withDetachedWorktree(projectRoot, sha, (dir) => call(['create-pr', ticket, '--draft', '--head', plan.branch!.name, '--base', line], dir), { env, tempRoot: deps.tempRoot })
    if (!opened.ok) return { id: 'pull-request', state: 'failed', detail: `no checkout to open the pull request from: ${opened.error}` }
    const outcome = opened.value
    if (outcome.kind !== 'exit' || outcome.code !== 0) return { id: 'pull-request', state: 'failed', detail: said(outcome) }
    const url = /https?:\/\/\S+\/pull\/\d+/.exec(outcome.stdout)?.[0]
    return { id: 'pull-request', state: 'done', detail: `draft pull request from ${plan.branch.name} into ${line} opened${url === undefined ? '' : `: ${url}`}` }
  }

  /** Whether the issue of the ticket is open on the forge, as the ticket tool reads it; `null` when it cannot be told. */
  const issueIsOpen = async (): Promise<boolean | null> => {
    const outcome = await call(['get-ticket', ticket, '--json'])
    if (outcome.kind !== 'exit' || outcome.code !== 0) return null
    try {
      const state = (JSON.parse(outcome.stdout) as { state?: unknown }).state
      const normalised = typeof state === 'string' ? state.trim().toLowerCase() : ''
      return normalised === 'open' ? true : normalised === 'closed' ? false : null
    } catch {
      return null
    }
  }

  let reopenFailed = false
  const reopen = async (): Promise<MoveStepResult> => {
    // What the guards of AI Testing read is the branch they run on, so the call is made from a worktree on the new branch, at the commit that was pushed: from the checkout of
    // the developer they would find the merged head next to the new branch (several branches), another ticket's branch, or the branch of an agent, and refuse
    const branchName = plan.branch?.name ?? null
    const byHand = (): void => {
      reopenFailed = true
      const command = `workflow-cli.sh update-status ${ticket} ${shellWord(plan.reopenStatus)}`
      todo.push(
        branchName === null
          ? `Move the ticket yourself: ${command}.`
          : `Move the ticket yourself, from a checkout of its branch (the guards of that status look at the branch they run on): git fetch origin, then git worktree add <a new folder> ${shellWord(branchName)}, then, in that folder, ${command}.`
      )
    }
    const sha = pushedSha()
    if (branchName !== null && sha === null) {
      byHand()
      return { id: 'ticket', state: 'failed', detail: `${branchName} is not a commit this clone knows: fetch origin, then run the command again` }
    }
    const made =
      branchName !== null && sha !== null ? await withBranchWorktree(projectRoot, branchName, sha, reopenFrom, { env, tempRoot: deps.tempRoot }) : { ok: true as const, value: await reopenFrom() }
    if (!made.ok) {
      byHand()
      return { id: 'ticket', state: 'failed', detail: `no checkout of ${branchName} to move the ticket from: ${made.error}` }
    }
    const outcome = made.value
    if (outcome.kind !== 'exit' || outcome.code !== 0) {
      byHand()
      return { id: 'ticket', state: 'failed', detail: said(outcome) }
    }
    // the status moved: the issue must be open too, because the milestone gate counts open tickets only
    const open = await issueIsOpen()
    if (open !== true) {
      reopenFailed = true
      // a key names no GitHub issue: there is no command of gh to give for it
      todo.push(options.ticketKey.style === 'number' ? `Reopen the issue yourself: gh issue reopen ${ticket}.` : `Reopen ${ticket} yourself in the ticket tool.`)
      return {
        id: 'ticket',
        state: 'failed',
        detail:
          open === false
            ? `${showTicket(ticket)} is at ${plan.reopenStatus} but its issue is still closed`
            : `${showTicket(ticket)} is at ${plan.reopenStatus}, and whether its issue is open could not be read back`
      }
    }
    return { id: 'ticket', state: 'done', detail: `${showTicket(ticket)} reopened and moved to ${plan.reopenStatus}` }
  }

  const milestone = async (): Promise<MoveStepResult> => {
    const step = plan.steps.find((entry) => entry.id === 'milestone')
    if (step?.already === true) return { id: 'milestone', state: 'already', detail: `${showTicket(ticket)} is in ${plan.target.milestone} already` }
    const outcome = await call(['milestone', 'assign', ticket, plan.target.milestone])
    if (outcome.kind === 'exit' && outcome.code === 0) return { id: 'milestone', state: 'done', detail: `${showTicket(ticket)} is in ${plan.target.milestone}` }
    todo.push(`Set the milestone yourself: workflow-cli.sh milestone assign ${ticket} ${shellWord(plan.target.milestone)}.`)
    return { id: 'milestone', state: 'failed', detail: said(outcome) }
  }

  const children = async (): Promise<MoveStepResult> => {
    const late = plan.children.moving.filter((child) => child.milestone !== plan.target.milestone)
    if (late.length === 0) return { id: 'children', state: 'already', detail: `the bundled children are in ${plan.target.milestone} already` }
    const moved: string[] = []
    const failed: string[] = []
    for (const child of late) {
      const outcome = await call(['milestone', 'assign', child.number, plan.target.milestone])
      if (outcome.kind === 'exit' && outcome.code === 0) moved.push(showTicket(child.number))
      else failed.push(`${showTicket(child.number)} (${said(outcome)})`)
    }
    if (failed.length > 0) {
      todo.push(`Set the milestone of ${failed.map((entry) => entry.split(' ')[0]).join(', ')} yourself: workflow-cli.sh milestone assign <child> ${shellWord(plan.target.milestone)}.`)
      return { id: 'children', state: 'failed', detail: `${failed.join(', ')} not moved${moved.length > 0 ? `; ${moved.join(', ')} moved` : ''}` }
    }
    return { id: 'children', state: 'done', detail: `${moved.join(', ')} moved to ${plan.target.milestone}: their commit is on the branch of ${showTicket(ticket)}` }
  }

  const comment = async (): Promise<MoveStepResult> => {
    const directory = mkdtempSync(path.join(deps.tempRoot ?? tmpdir(), 'sf-line-move-note-'))
    try {
      const file = path.join(directory, 'comment.md')
      const body = [
        `Moved from ${plan.ticket.milestone ?? 'no milestone'} to ${plan.target.milestone} with \`sf workflow line move\`.`,
        '',
        `- Work: ${plan.work}`,
        ...(plan.target.line === null ? [] : [`- Line: ${plan.source === null ? 'none' : plan.source} → ${plan.target.line}`]),
        ...(plan.branch === null ? [] : [`- Branch: ${plan.branch.name}`]),
        ...(plan.children.moving.length > 0 ? [`- Bundled children moved with it: ${plan.children.moving.map((child) => showTicket(child.number)).join(', ')}`] : []),
        ...(reopenFailed ? [`- Still to do: the ticket is not reopened yet (workflow-cli.sh update-status ${ticket} ${shellWord(plan.reopenStatus)}, from a checkout of its branch).`] : [])
      ].join('\n')
      writeFileSync(file, `${body}\n`)
      const outcome = await call(['comment', ticket, file])
      if (outcome.kind === 'exit' && outcome.code === 0) return { id: 'comment', state: 'done', detail: `a comment records the move on ${showTicket(ticket)}` }
      warnings.push(`The comment on ${showTicket(ticket)} was not posted (${said(outcome)}): the move itself was made.`)
      return { id: 'comment', state: 'skipped', detail: 'the comment was not posted' }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  const runners: Record<string, () => Promise<MoveStepResult> | MoveStepResult> = { retarget, branch, 'pull-request': pullRequest, ticket: reopen, milestone, children, comment }
  // the work comes first, and nothing that moves the ticket follows a step of it that failed: a ticket in the new milestone with its work on the old line is the state this command exists to prevent.
  // The reopening is not of the work: it comes after the milestone, and a refused one leaves the work and the milestone where they are, with the command to run by hand: the rerun finishes it
  const work = new Set(['retarget', 'branch', 'pull-request'])
  for (const step of plan.steps) {
    if (blocked !== null && step.id !== 'comment') {
      results.push({ id: step.id, state: 'skipped', detail: `not attempted: ${blocked}` })
      continue
    }
    if (blocked !== null) {
      results.push({ id: step.id, state: 'skipped', detail: 'not posted: the move is not complete' })
      continue
    }
    let result: MoveStepResult
    try {
      result = await runners[step.id]()
    } catch (error) {
      result = { id: step.id, state: 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
    results.push(result)
    if (result.state === 'failed' && work.has(step.id)) blocked = `${step.id} failed`
  }

  const failed = results.some((result) => result.state === 'failed')
  deps.out(renderMoveOutcome({ ticket, milestone: plan.target.milestone, results, warnings, rerun, todo }))
  return failed ? 1 : 0
}
