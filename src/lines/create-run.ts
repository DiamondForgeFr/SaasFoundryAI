import chalk from 'chalk'

import { assertGitBranchName } from '../run'
import { readBranches } from './branches'
import { gateRefusal, memoisedMilestoneSource, planLineCreate, type LineCreatePlan, type LineCreateRefusal, type LineCreateRequest } from './create'
import { renderCreateOutcome, renderCreatePlan, renderRefusal, type PlannedStep, type StepId, type StepResult } from './create-render'
import { fetchBranch, originSha, originUrls, pushNewBranch } from './cut'
import { renderMilestoneGate, runMilestoneGate } from './gate'
import { workflowCliMilestoneSource, type MilestoneRead, type MilestoneSource } from './milestones'
import { applyProtection, firstGithubRepository, ghApiIn, ghTimeoutFor, readProtection, type GhApi, type ProtectionInput, type ProtectionOutcome } from './protection'
import { plainText } from './render'
import { readLines, workingBranchOf } from './resolve'
import { readLineSettings, readReleasePattern } from './settings'
import { declareStream, ensureStreamLabel } from './stream-declare'

/**
 * `sf workflow line create` (#1437, FR-LINES-006): reads everything, prints what it is about to do, then does it, step by step.
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when the line exists on origin with the protection it needs (created now, or already
 * in place); `2` when a rule refused it and nothing was changed; `1` for a misuse, when it could not tell (and nothing was changed),
 * or when a step failed after an earlier one succeeded: the report then says what is in place, and a rerun finishes the rest.
 *
 * Nothing is changed before the plan is printed, and `--dry-run` stops there. The reads are the same either way, `git fetch --prune
 * origin` included: it moves only this clone's remote-tracking refs.
 */

export interface LineCreateRunOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`. */
  manifest: unknown
  request: LineCreateRequest
  dryRun: boolean
  timeoutMs: number
}

export interface LineCreateDeps {
  env?: NodeJS.ProcessEnv
  out?: (text: string) => void
  err?: (text: string) => void
  /** `gh api`, for the repository's rulesets; the real `gh` by default. */
  gh?: GhApi
  /** The milestones, as the ticket tool answers them; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
}

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

/** The command that does it again, as typed. */
function rerunCommand(request: LineCreateRequest, plan: LineCreatePlan): string {
  if (request.kind === 'milestone') return `sf workflow line create --milestone ${shellWord(request.version)}`
  if (request.kind === 'stream') return `sf workflow line create --stream ${shellWord(request.name)}${request.label === undefined ? '' : ` --label ${shellWord(request.label)}`}`
  // the version the freeze resolved, never the one the person left out: once rc-<version> is open, the active milestone is the next one, and a rerun without it would freeze that
  const version = request.version ?? plan.version
  return `sf workflow line create --freeze${version === null ? '' : ` ${shellWord(version)}`}${request.releaseTicket === undefined ? '' : ` --ticket ${shellWord(request.releaseTicket)}`}`
}

/** The order the steps run in. A freeze protects first: the ruleset covers a pattern, so no `rc-*` branch exists without it. */
function stepOrder(plan: LineCreatePlan): StepId[] {
  if (plan.kind === 'freeze') return ['protection', 'push']
  if (plan.kind === 'stream') return ['push', 'protection', 'label', 'manifest']
  return ['push', 'protection']
}

function plannedSteps(plan: LineCreatePlan, protection: Awaited<ReturnType<typeof readProtection>>, baseSha: string | null): PlannedStep[] {
  const text: Record<StepId, string> = {
    push: plan.branchExists ? `${plan.branch} is already on origin: nothing to push` : `push ${plan.branch} at ${baseSha === null ? 'origin' : baseSha.slice(0, 7)}, only if it does not exist yet`,
    protection:
      protection.unsupported !== null
        ? 'protection: not read (origin is not a repository of GitHub), apply the rule by hand'
        : protection.actions.length > 0
          ? `protection: ${protection.actions.map((action) => `${action.type} the ruleset "${action.name}"`).join(', ')}`
          : `protection: read what protects ${plan.branch}, nothing to change`,
    label: plan.stream === null ? '' : `label: make sure ${plan.stream.label} exists in the ticket tool`,
    manifest: plan.stream === null ? '' : plan.stream.declared ? 'manifest: the stream is already declared' : `manifest: declare ${plan.stream.name} in workflow.lines.streams (not committed)`
  }
  return stepOrder(plan).map((id) => ({ id, text: text[id] }))
}

/** Runs the command, and returns the exit code. */
export async function runLineCreate(options: LineCreateRunOptions, deps: LineCreateDeps = {}): Promise<number> {
  const { projectRoot, manifest, request, dryRun, timeoutMs } = options
  const env = deps.env ?? process.env
  const out = deps.out ?? ((text: string) => console.log(text))
  const err = deps.err ?? ((text: string) => console.error(text))
  const fail = (message: string): number => {
    err(chalk.red(`\n❌ ${plainText(message)}\n`))
    return 1
  }
  const refuse = (refusal: LineCreateRefusal): number => {
    err(renderRefusal(refusal))
    return refusal.exit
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

  // a line is cut from what origin has: without an origin that was fetched, there is nothing to cut from, and the answer is not a guess
  if (report.sources.branches.remote === null) return fail('This repository has no remote called origin: a line is cut on origin, from what origin has. Add the remote, then run the command again.')
  const fetchIssue = report.issues.find((issue) => issue.code === 'fetch-failed')
  if (fetchIssue !== undefined) return fail(`${fetchIssue.message} ${fetchIssue.remediation}`)

  const branches = readBranches(projectRoot, { env })
  if (!branches.ok) return fail(`Cannot read the branches: ${branches.error}`)
  const open: MilestoneRead = await source.list('open')
  const settings = readLineSettings(manifest).settings
  const releasePattern = readReleasePattern(manifest).pattern
  const workingBranch = workingBranchOf(manifest)

  // ---- what to do about it
  const planned = planLineCreate(request, { report, milestones: open, refs: branches.read.refs, settings, releasePattern, workingBranch })
  if (!planned.ok) return refuse(planned.refusal)
  const { plan } = planned
  for (const name of [plan.branch, plan.base]) {
    if (name === null) continue
    try {
      assertGitBranchName(name)
    } catch {
      return fail(`${JSON.stringify(name)} is not a branch name git accepts: check workflow.branchNaming and workflow.workingBranch in .saasfoundry.json.`)
    }
  }

  // ---- a freeze waits for the milestone gate: nothing is cut, protected or written unless it passes
  if (plan.gate === 'required' && request.kind === 'freeze') {
    let run: Awaited<ReturnType<typeof runMilestoneGate>>
    try {
      run = await runMilestoneGate({ projectRoot, manifest, action: 'freeze', target: plan.version ?? undefined, releaseTicket: request.releaseTicket, milestoneSource: source, timeoutMs, env })
    } catch (error) {
      run = { ok: false, error: `The gate could not run: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!run.ok) return fail(run.error)
    out(renderMilestoneGate(run.result))
    const refusal = gateRefusal(run.result, request.releaseTicket !== undefined)
    if (refusal !== null) return refuse(refusal)
  }

  // ---- the commit it is cut at, and what protects it
  let baseSha: string | null = null
  if (plan.base !== null) {
    const found = originSha(projectRoot, plan.base, { env })
    if (!found.ok) return fail(found.error)
    baseSha = found.sha
  }
  const repository = firstGithubRepository(originUrls(projectRoot, { env }), env)
  const protectionInput: ProtectionInput = {
    api: deps.gh ?? ghApiIn(projectRoot, env, ghTimeoutFor(timeoutMs)),
    repository,
    branch: plan.branch,
    kind: plan.lineKind,
    settings,
    releasePattern,
    workingBranch
  }
  let protection: Awaited<ReturnType<typeof readProtection>>
  try {
    protection = await readProtection(protectionInput)
  } catch (error) {
    return fail(`What protects ${plan.branch} could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (protection.blocking !== null) return fail(protection.blocking)

  // ---- the plan, before anything is done
  const steps = plannedSteps(plan, protection, baseSha)
  out(renderCreatePlan({ plan, repository: repository === null ? null : `${repository.owner}/${repository.repo}`, baseSha, protection, steps, manifestPath: '.saasfoundry.json' }))
  if (dryRun) {
    out('Dry run: nothing was pushed, protected, labelled or written.\n')
    return 0
  }

  // ---- the steps, each idempotent and independent of the others, except that nothing follows a branch that could not be created
  const results: StepResult[] = []
  const notes: string[] = []
  const warnings: string[] = []
  let failure: ProtectionOutcome['failure'] = null
  let protectionState: ProtectionOutcome['state'] | null = null
  let pushFailed = false

  const protect = async (): Promise<StepResult> => {
    let outcome: ProtectionOutcome
    try {
      outcome = await applyProtection(protectionInput, protection)
    } catch (error) {
      return { id: 'protection', state: 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
    protectionState = outcome.state
    warnings.push(...outcome.warnings)
    failure = outcome.failure
    switch (outcome.state) {
      case 'applied':
        return {
          id: 'protection',
          state: 'done',
          detail: `${outcome.detail}${outcome.steps.length > 0 ? ` (${outcome.steps.map((step) => `${step.action.type} ruleset "${step.action.name}"`).join(', ')})` : ''}`
        }
      case 'already':
      case 'ok':
        return { id: 'protection', state: 'already', detail: outcome.detail }
      case 'unsupported':
        warnings.push(outcome.detail)
        return { id: 'protection', state: 'skipped', detail: 'origin is not a repository of GitHub this command can read' }
      case 'unknown':
        return { id: 'protection', state: 'skipped', detail: outcome.detail }
      default:
        return { id: 'protection', state: 'failed', detail: outcome.detail }
    }
  }

  const push = (): StepResult => {
    if (plan.branchExists) return { id: 'push', state: 'already', detail: `${plan.branch} is already on origin` }
    if (baseSha === null) return { id: 'push', state: 'failed', detail: 'there is no commit to cut the branch at' }
    const pushed = pushNewBranch(projectRoot, baseSha, plan.branch, { env })
    if (pushed.kind === 'exists') return { id: 'push', state: 'already', detail: `${plan.branch} was created on origin by someone else meanwhile: nothing was pushed` }
    if (pushed.kind === 'failed') {
      pushFailed = true
      return { id: 'push', state: 'failed', detail: pushed.message }
    }
    const fetched = fetchBranch(projectRoot, plan.branch, { env })
    if (!fetched.ok) warnings.push(`${plan.branch} was created, and this clone could not fetch it (${fetched.error}): run git fetch origin.`)
    return { id: 'push', state: 'done', detail: `${plan.branch} created on origin at ${baseSha.slice(0, 7)}` }
  }

  const label = async (): Promise<StepResult> => {
    if (plan.stream === null) return { id: 'label', state: 'skipped', detail: 'not a stream' }
    const made = await ensureStreamLabel(projectRoot, plan.stream.name, plan.stream.label, { env, timeoutMs })
    if (made.state === 'skipped') warnings.push(`The label ${plan.stream.label} was not created (${made.message ?? 'the ticket tool cannot'}): create it in the ticket tool by hand.`)
    return {
      id: 'label',
      state: made.state === 'created' ? 'done' : made.state,
      detail: made.state === 'created' ? `${plan.stream.label} created in the ticket tool` : made.state === 'already' ? `${plan.stream.label} already exists` : (made.message ?? '')
    }
  }

  const manifestStep = async (): Promise<StepResult> => {
    if (plan.stream === null) return { id: 'manifest', state: 'skipped', detail: 'not a stream' }
    const declared = await declareStream(projectRoot, plan.stream.name, plan.stream.label)
    if (declared.state === 'declared') {
      notes.push(
        `The stream is declared in .saasfoundry.json of this checkout, and not committed: format the file with your formatter, then send it to ${workingBranch} through a pull request. Until it reaches a branch, nothing routes the label ${plan.stream.label} to ${plan.branch}.`
      )
      return { id: 'manifest', state: 'done', detail: `${plan.stream.name} added to workflow.lines.streams` }
    }
    return { id: 'manifest', state: declared.state, detail: declared.state === 'already' ? `${plan.stream.name} is already declared with that label` : (declared.message ?? '') }
  }

  const runners: Record<StepId, () => Promise<StepResult> | StepResult> = { protection: protect, push, label, manifest: manifestStep }
  for (const id of stepOrder(plan)) {
    if (pushFailed) {
      results.push({ id, state: 'skipped', detail: `not attempted: ${plan.branch} could not be created` })
      continue
    }
    try {
      results.push(await runners[id]())
    } catch (error) {
      results.push({ id, state: 'failed', detail: error instanceof Error ? error.message : String(error) })
    }
  }

  const failed = results.some((result) => result.state === 'failed')
  out(renderCreateOutcome({ branch: plan.branch, results, failure, protectionState, warnings, notes, rerun: rerunCommand(request, plan) }))
  return failed ? 1 : 0
}
