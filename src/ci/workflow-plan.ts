import { AGENT_LOCAL_CI_CONTEXT, type LocalCiGateResult } from '../local-ci-gate'
import { MOLTEN_PROJECT_FILE } from '../molten-pipeline'
import type { CiCommitment, CiDay, CiKind, CiResourceId, CiWindow } from '../types'
import { andList, orList } from './config-issue'
import { CI_CONSTRAINTS, type PlacementConstraint, type PlacementContext, type RepositoryVisibility } from './constraints'
import { CI_KIND_LABELS } from './kinds'
import { firstRefusal, type CiPlacementReading, type PlacedKind } from './placement'
import { windowText } from './placement-view'
import { CI_MACHINE_VIA_DEFAULT, CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, githubRunnerLabelProblem, isMachineLabel, windowCovers } from './resources'

/**
 * Where the GitHub workflow of the harness runs what (#1419, FR-CIP-005): the plan that `sf ci generate` renders `test.yml` from.
 *
 * Three of the four kinds of work have something to run on GitHub: the pull-request-ready check (the pull requests, the merge queue and the
 * pushes to the working branches), the nightly suites (the weekly schedule) and the release builds (the pushes to the main branch, to an `rc-*`
 * branch and to a tag). The agent's tests while coding have no GitHub counterpart. For each of them the plan says whether the workflow runs the
 * work on GitHub-hosted runners, on a lent machine registered as a self-hosted runner (`runner`), or not at all because the placement puts it on
 * this computer or on a machine an executor drives (`elsewhere`): what runs there goes through the project's local scripts.
 *
 * **The manifest is not authoritative on its own.** The plan is made from the reading of the placement (`readCiPlacement`, which is what
 * `sf ci placement --json` prints), never from `ci.placement` raw, and it refuses while that reading reports a value that does not hold or a
 * `state` issue (a recorded placement that no longer holds against the constraints). It then checks each place against the constraints once more
 * on its own, so that a kind that needs secrets is never rendered onto a resource that the constraints refuse, whatever the reading says.
 *
 * **Nobody chose is as before.** A kind whose reason is `default` (nothing in the manifest chose where it runs) is planned on GitHub-hosted
 * runners, which is where today's workflow runs everything: a project that records nothing, or only the default, is rendered exactly as before
 * the placement existed. `sf update` therefore never changes the validation of a project that has not chosen.
 */

/** The kinds of work the GitHub workflow serves. */
export const WORKFLOW_KINDS = ['prReady', 'nightly', 'release'] as const satisfies readonly CiKind[]
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number]

/**
 * What of the commitment of a lent machine the generated workflow acts on (#1423, FR-CIP-008): the window, the load and the disk are checked on the
 * machine before a heavy job starts, the cores and the memory give the limits of the PostgreSQL service container. The rest of a commitment (the low
 * priority, the sites to protect) is not a thing a workflow can hold a job to, and stays out of it. Absent from a place that commits to none of it.
 */
export interface RunnerCommitment {
  windows?: CiWindow[]
  /** The zone the windows are written in. Only carried with `windows`: without them it says nothing the workflow could use. */
  timezone?: string
  maxLoadPerCore?: number
  maxDiskGb?: number
  maxCores?: number
  maxMemoryGb?: number
}

/** Where the workflow runs a kind of work. */
export type CiPlace =
  /** GitHub-hosted runners (`ubuntu-latest`): where the workflow runs it today. */
  | { type: 'github' }
  /** A lent machine registered as a self-hosted runner of the repository, under its label, and what it commits to that the workflow acts on. */
  | { type: 'runner'; label: string; commitment?: RunnerCommitment }
  /** This computer, or a machine an executor drives: the workflow runs none of it. `resource` is `local` or the machine's label. */
  | { type: 'elsewhere'; resource: CiResourceId }

export interface CiWorkflowPlan {
  places: Record<WorkflowKind, CiPlace>
  /**
   * The commit statuses the job `local_statuses` waits for on the head of a pull request: the local CI of the project, as the gate resolves it.
   * Not empty exactly when the pull-request-ready check is `elsewhere`.
   */
  localStatuses: string[]
}

/** The plan of a project that chose nothing, and of one that chose GitHub: the workflow as before the placement existed. */
export const GITHUB_ONLY_PLAN: CiWorkflowPlan = { places: { prReady: { type: 'github' }, nightly: { type: 'github' }, release: { type: 'github' } }, localStatuses: [] }

/** Whether a plan leaves every kind on GitHub-hosted runners, so that the workflow is rendered as it was before the placement existed. */
export function isGithubOnly(plan: CiWorkflowPlan | undefined): boolean {
  return plan === undefined || WORKFLOW_KINDS.every((kind) => plan.places[kind].type === 'github')
}

/** One thing that stops the workflow from being generated, with how to fix it. */
export interface WorkflowRefusal {
  path: string
  issue: string
  remediation: string
}

export type WorkflowPlanResult = { ok: true; plan: CiWorkflowPlan; warnings: string[] } | { ok: false; refusals: WorkflowRefusal[] }

export interface WorkflowPlanInput {
  reading: CiPlacementReading
  /** What the reading was made against (the visibility of the repository, the platform of this computer): the constraints are applied again against it. */
  context?: PlacementContext
  /** The local CI of the project as the gate resolves it. Needed when the pull-request-ready check is not on GitHub. */
  localGate?: LocalCiGateResult
  constraints?: readonly PlacementConstraint[]
  /** The moment the warnings that look ahead (the nightly schedule against the windows of its machine) start from. Default: now. */
  now?: Date
}

/**
 * A commit status context the workflow may carry: printable ASCII without a single quote (it is written inside a single-quoted YAML string), no
 * expression, a sane length. It reaches an environment variable of the job.
 */
const STATUS_CONTEXT = /^[\x20-\x26\x28-\x7e]{1,200}$/

function isUsableStatusContext(context: string): boolean {
  return STATUS_CONTEXT.test(context) && !context.includes('{{') && !context.includes('}}')
}

/** How a machine is driven: an executor unless it says it is a runner. */
function viaOf(reading: CiPlacementReading, label: string): 'executor' | 'runner' | undefined {
  const machine = reading.resources.machines.find((candidate) => candidate.label === label)
  return machine === undefined ? undefined : (machine.via ?? CI_MACHINE_VIA_DEFAULT)
}

/**
 * What of a commitment the workflow acts on, or `undefined` when the machine commits to none of it. A `timezone` goes with the windows it belongs to and
 * is dropped without them, so that a commitment that holds only a zone renders as one that holds nothing.
 */
export function runnerCommitmentOf(commitment: CiCommitment | undefined): RunnerCommitment | undefined {
  if (commitment === undefined) return undefined
  const acted: RunnerCommitment = {}
  if (commitment.windows !== undefined && commitment.windows.length > 0) {
    acted.windows = commitment.windows.map((window) => ({ days: [...window.days], from: window.from, to: window.to }))
    if (commitment.timezone !== undefined) acted.timezone = commitment.timezone
  }
  if (commitment.maxLoadPerCore !== undefined) acted.maxLoadPerCore = commitment.maxLoadPerCore
  if (commitment.maxDiskGb !== undefined) acted.maxDiskGb = commitment.maxDiskGb
  if (commitment.maxCores !== undefined) acted.maxCores = commitment.maxCores
  if (commitment.maxMemoryGb !== undefined) acted.maxMemoryGb = commitment.maxMemoryGb
  return Object.keys(acted).length === 0 ? undefined : acted
}

/** Whether a commitment holds something the `commitment` job of the workflow checks before a heavy job: a window, a load or a disk. */
export function isGateable(commitment: RunnerCommitment | undefined): boolean {
  return commitment !== undefined && (commitment.windows !== undefined || commitment.maxLoadPerCore !== undefined || commitment.maxDiskGb !== undefined)
}

/** The commitments of the machines the plan puts a kind on, each machine once, in the order of the kinds. */
export function runnerCommitmentsOf(plan: CiWorkflowPlan): Array<{ label: string; commitment: RunnerCommitment }> {
  const seen = new Set<string>()
  const found: Array<{ label: string; commitment: RunnerCommitment }> = []
  for (const kind of WORKFLOW_KINDS) {
    const place = plan.places[kind]
    if (place.type !== 'runner' || place.commitment === undefined || seen.has(place.label)) continue
    seen.add(place.label)
    found.push({ label: place.label, commitment: place.commitment })
  }
  return found
}

/**
 * Whether the plan puts a kind on a runner whose owner commits to something the workflow acts on. Only then is the workflow rendered with the
 * `commitment` job: a plan whose machines commit to nothing renders as it did before the commitments were enforced (#1423).
 */
export function hasRunnerCommitment(plan: CiWorkflowPlan | undefined): boolean {
  return plan !== undefined && runnerCommitmentsOf(plan).length > 0
}

/** The place of one kind, or why it has none. */
function placeOf(placed: PlacedKind, reading: CiPlacementReading): { place: CiPlace } | { refusal: WorkflowRefusal } {
  const path = `ci.placement.${placed.kind}`
  if (placed.resource === null)
    return {
      refusal: { path, issue: `The ${placed.label} cannot be placed: ${placed.reason.detail}.`, remediation: 'Run sf ci placement to see which constraint leaves it no resource, and what to declare.' }
    }
  // nobody chose where this kind runs: the workflow keeps running it where it ran before the placement existed
  if (placed.reason.type === 'default') return { place: { type: 'github' } }
  if (placed.resource === CI_RESOURCE_GITHUB) return { place: { type: 'github' } }
  if (placed.resource === CI_RESOURCE_LOCAL) return { place: { type: 'elsewhere', resource: CI_RESOURCE_LOCAL } }
  const via = viaOf(reading, placed.resource)
  if (via === undefined)
    return {
      refusal: {
        path,
        issue: `The ${placed.label} is placed on ${placed.resource}, which is not a declared machine.`,
        remediation: `Declare ${placed.resource} in ci.resources.machines, or choose another resource with sf ci policy set fixed <resource>.`
      }
    }
  if (via === 'executor') return { place: { type: 'elsewhere', resource: placed.resource } }
  // a label is written into the workflow: it must be a label, and nothing else
  if (!isMachineLabel(placed.resource))
    return {
      refusal: {
        path,
        issue: `The ${placed.label} is placed on a machine whose label is not a machine label.`,
        remediation: 'Give the machine a label of letters and digits joined by one "_" or "-" in ci.resources.machines.'
      }
    }
  // `runs-on: [self-hosted, linux]` goes to any self-hosted runner that has the label, and GitHub gives `linux`, `x64`... to every one of them (#1420): a
  // workflow written with such a label could send this work to a machine that is not the one the developer lent, and the lent one the work of another
  const reserved = githubRunnerLabelProblem(placed.resource, placed.resource)
  if (reserved !== undefined)
    return {
      refusal: {
        path,
        issue: `The ${placed.label} is placed on ${placed.resource}, a self-hosted runner, but ${reserved}.`,
        remediation: `Record the machine under a label of your own (sf ci machine commit <label>, then sf ci policy set fixed <label>), or record this one as driven by an executor (via: executor, sf ci machine join ${placed.resource} --as executor).`
      }
    }
  const commitment = runnerCommitmentOf(reading.resources.machines.find((candidate) => candidate.label === placed.resource)?.commitment)
  return { place: { type: 'runner', label: placed.resource, ...(commitment !== undefined ? { commitment } : {}) } }
}

/** The resource a place stands for, as the constraints name it. */
function resourceOf(place: CiPlace): CiResourceId {
  return place.type === 'github' ? CI_RESOURCE_GITHUB : place.type === 'runner' ? place.label : place.resource
}

/** What the reading reports that stops the generation: a value that does not hold, a key that must not be there, where the placement stands against the constraints. */
function blockingIssues(reading: CiPlacementReading): WorkflowRefusal[] {
  return reading.issues.filter((issue) => issue.kind === 'state' || issue.kind === 'key' || !issue.path.startsWith('ci.overflow')).map(({ path, issue, remediation }) => ({ path, issue, remediation }))
}

/**
 * The plan of the workflow for a reading of the placement, or what stops it. It reads nothing and writes nothing.
 */
export function planCiWorkflow({ reading, context = {}, localGate, constraints = CI_CONSTRAINTS, now = new Date() }: WorkflowPlanInput): WorkflowPlanResult {
  const refusals = blockingIssues(reading)
  const places: Partial<Record<WorkflowKind, CiPlace>> = {}
  for (const kind of WORKFLOW_KINDS) {
    const placed = reading.kinds.find((candidate) => candidate.kind === kind)
    if (placed === undefined) {
      refusals.push({ path: `ci.placement.${kind}`, issue: `The ${CI_KIND_LABELS[kind]} is not in the placement.`, remediation: 'Run sf ci placement.' })
      continue
    }
    const decided = placeOf(placed, reading)
    if ('refusal' in decided) {
      refusals.push(decided.refusal)
      continue
    }
    places[kind] = decided.place
    // The constraints once more, on the place itself: a kind that needs secrets is never rendered onto a resource they refuse, whatever the manifest records.
    // Not for a kind nobody chose a place for: it is rendered as before the placement existed, the legacy workflow uses no secret of the project, and a
    // project that declared a need but chose nothing keeps the workflow it has (its need is for a place it has not chosen yet).
    const refused =
      placed.reason.type === 'default' ? undefined : firstRefusal(kind, resourceOf(decided.place), { ...context, resources: reading.resources, needs: reading.needs, isForkPr: false }, constraints)
    if (refused !== undefined)
      refusals.push({
        path: `ci.placement.${kind}`,
        issue: `The ${CI_KIND_LABELS[kind]} cannot run on ${resourceOf(decided.place)}: ${refused.id}: ${refused.reason}.`,
        remediation: `Choose where the work runs with sf ci policy set fixed <resource>, or declare a resource that meets the constraint, then generate the definitions again.`
      })
  }

  let localStatuses: string[] = []
  if (places.prReady?.type === 'elsewhere') {
    const gate = localGate
    if (gate === undefined || 'error' in gate)
      refusals.push({
        path: 'workflow.localCi.requiredStatuses',
        issue: `The pull-request-ready check is on ${places.prReady.resource === CI_RESOURCE_LOCAL ? 'this computer' : places.prReady.resource}, and the local CI statuses it publishes cannot be read${gate === undefined ? '' : `: ${gate.error}`}.`,
        remediation: 'Fix the declaration of the local CI (sf workflow set-local-ci), then generate the definitions again.'
      })
    else if (gate.requiredStatuses.length === 0)
      refusals.push({
        path: 'workflow.localCi.requiredStatuses',
        issue: 'The pull-request-ready check is not on GitHub, and the project declares no local CI statuses: GitHub would validate nothing.',
        remediation: 'Declare the local CI (sf workflow set-local-ci), or put the check on GitHub with sf ci policy set fixed github.'
      })
    else if (!gate.requiredStatuses.every(isUsableStatusContext))
      refusals.push({
        path: 'workflow.localCi.requiredStatuses',
        issue: 'A required local CI status is not printable ASCII of at most 200 characters without an expression: it cannot be written into a workflow.',
        remediation: 'Rename the status in the local CI declaration, then generate the definitions again.'
      })
    else localStatuses = [...gate.requiredStatuses]
  }

  // A self-hosted runner of a public repository runs the code of any pull request that edits the workflow file: GitHub does not stop a fork's
  // pull request from naming the runner in the copy of the workflow it carries, so the generated conditions cannot keep a fork off it. Only a
  // repository known to be private or internal may have one: a visibility that was not read is treated as public, as the constraints treat it (the safe side).
  const runnerLabels = runnerLabelsOf(places)
  const runnerRefusal = runnerVisibilityRefusal(runnerLabels, context.visibility)
  if (runnerRefusal !== undefined) {
    refusals.push(
      runnerRefusal.unread
        ? {
            path: 'ci.resources.machines',
            issue: runnerRefusal.issue,
            remediation:
              'Let the CLI read the repository (the push remote must be a GitHub repository, and gh must be signed in), then generate the definitions again; or run the work on GitHub-hosted runners (sf ci policy set fixed github), or drive the machine through an executor instead of a runner (via: executor).'
          }
        : {
            path: 'ci.resources.machines',
            issue: runnerRefusal.issue,
            remediation:
              'Run the work on GitHub-hosted runners (sf ci policy set fixed github), drive the machine through an executor instead of a runner (via: executor), or make the repository private.'
          }
    )
  }

  if (refusals.length > 0) return { ok: false, refusals }
  const plan: CiWorkflowPlan = { places: places as Record<WorkflowKind, CiPlace>, localStatuses }
  return { ok: true, plan, warnings: warningsOf(plan, reading, localGate, now) }
}

/**
 * Why a repository may not have a self-hosted runner, in the words `sf ci generate` and `sf ci machine join --as runner` both use (#1420 reads the visibility the
 * same way, and refuses with the same sentence), or `undefined` when it may: only a repository known to be private or internal may. `unread` says that GitHub
 * did not answer, which is treated as public. Nothing the caller is passed lifts it.
 */
export function runnerVisibilityRefusal(runnerLabels: readonly string[], visibility: RepositoryVisibility | undefined): { unread: boolean; issue: string } | undefined {
  if (runnerLabels.length === 0 || visibility === 'private' || visibility === 'internal') return undefined
  const subject = `${orList([...runnerLabels])} ${runnerLabels.length === 1 ? 'is' : 'are'} a self-hosted runner`
  const reach = `a pull request from a fork runs the workflow file it carries, and can name the runner in it, so no condition of the generated workflow keeps a fork's code off ${runnerLabels.length === 1 ? 'that machine' : 'those machines'}`
  return visibility === 'public'
    ? { unread: false, issue: `${subject} and the repository is public: ${reach}.` }
    : { unread: true, issue: `${subject} and the visibility of the repository could not be read, so it is treated as public (as the constraints do): ${reach}.` }
}

/** The labels of the self-hosted runners the places use, each once. */
function runnerLabelsOf(places: Partial<Record<WorkflowKind, CiPlace>>): string[] {
  const labels = WORKFLOW_KINDS.flatMap((kind) => {
    const place = places[kind]
    return place?.type === 'runner' ? [place.label] : []
  })
  return [...new Set(labels)]
}

/** The place of a kind as a sentence part, for the report. */
export function placeText(place: CiPlace): string {
  if (place.type === 'github') return 'GitHub-hosted runners'
  if (place.type === 'runner') return `${place.label} (self-hosted runner)`
  return place.resource === CI_RESOURCE_LOCAL ? 'this computer (not in the workflow)' : `${place.resource} (not in the workflow)`
}

/** What the developer should know about a plan that is allowed: it is never a reason to refuse. */
function warningsOf(plan: CiWorkflowPlan, reading: CiPlacementReading, localGate: LocalCiGateResult | undefined, now: Date): string[] {
  const warnings: string[] = []
  const runners = runnerLabelsOf(plan.places)
  if (plan.localStatuses.length > 0 && plan.localStatuses.every((context) => context === AGENT_LOCAL_CI_CONTEXT)) {
    warnings.push(
      `GitHub runs no validation of the pull-request-ready check, and the job that waits for ${AGENT_LOCAL_CI_CONTEXT} rests on a commit status the agent posts itself: anyone who can write commit statuses on the repository (a collaborator, a token, a workflow with statuses: write) can post it, so the gate trusts whoever posts that status, not a check GitHub ran. Name the statuses a pipeline publishes (sf workflow set-local-ci) to rest the gate on the verdicts of your local CI.`
    )
  }
  const unrequired = plan.localStatuses.length > 0 && localGate !== undefined && !('error' in localGate) ? (localGate.unrequiredMoltenStatuses ?? []) : []
  if (unrequired.length > 0) {
    warnings.push(
      `${MOLTEN_PROJECT_FILE} also runs ${andList(unrequired)}, which workflow.localCi.requiredStatuses does not require: the workflow waits only for the statuses it lists, so ${unrequired.length === 1 ? 'that job' : 'those jobs'} can fail on a pull request while GitHub stays green. Record ${unrequired.length === 1 ? 'it' : 'them'} with sf workflow set-local-ci --from-molten.`
    )
  }
  for (const label of runners) {
    const machine = reading.resources.machines.find((candidate) => candidate.label === label)
    // a runner is a Linux machine (a Mac or a Windows machine joins through an executor only, #1423), which GitHub supports for a service container if Docker is there
    if (machine === undefined) continue
    // only the commitment job runs before the lifecycle job is set up, and it runs for a window, a load or a disk limit only (#1425)
    const checked = isGateable(runnerCommitmentOf(machine.commitment))
      ? 'The commitment job checks it, and the other tools the jobs need, before the heavy jobs'
      : 'No commitment job checks this machine (no window, load or disk limit), so a missing Docker fails at "Set up job" with "docker: command not found"'
    warnings.push(`${label} needs Docker: the lifecycle job starts a PostgreSQL service container on it. ${checked} (sf ci guide lend).`)
  }
  warnings.push(...commitmentWarnings(plan, reading, now))
  const dropped = WORKFLOW_KINDS.filter((kind) => plan.places[kind].type === 'elsewhere')
  if (dropped.length > 0) {
    warnings.push(
      `GitHub no longer validates the ${andList(dropped.map((kind) => CI_KIND_LABELS[kind]))}: ${dropped.length === 1 ? 'it runs' : 'they run'} through the project's local scripts, and the merge queue, a manual run and the pull requests from a fork still run on GitHub-hosted runners.`
    )
  }
  if (plan.places.release.type === 'elsewhere')
    warnings.push('The release builds are off GitHub: a deployment workflow that waits for a green Tests run on the push to the main branch finds a run that validated nothing.')
  return warnings
}

/**
 * The schedule of the nightly suites in the template (`on.schedule`), in UTC: Monday at 03:00. A spec reads the template and compares, so that the warning
 * below never reasons about a time the workflow does not have.
 */
export const NIGHTLY_SCHEDULE = { cron: '0 3 * * 1', utcDay: 1, hour: 3, minute: 0 } as const

/** How many of the next weeks the schedule is held against the windows: a year, which is long enough for the clocks of a zone to change. */
const SCHEDULE_WEEKS = 52

const DAY_OF_UTC_INDEX: readonly CiDay[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** The day and the time of an instant on the clock of a time zone. */
function clockIn(timeZone: string, at: Date): { day: CiDay; minutes: number; text: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((part) => [part.type, part.value])
  )
  const day = parts.weekday.slice(0, 3).toLowerCase() as CiDay
  return { day, minutes: Number(parts.hour) * 60 + Number(parts.minute), text: `${day} ${parts.hour}:${parts.minute}` }
}

/**
 * Where the nightly schedule of the workflow falls against the windows of a machine, on the clock of the zone the windows are written in: on how many of the
 * next weeks it is outside them, and when it is, on the first of those. `undefined` when it is always inside. Without a zone nobody can say what the
 * schedule is on the clock of the machine, and this answers nothing.
 */
export function scheduleOutsideWindows(commitment: RunnerCommitment, now: Date): { outside: number; weeks: number; first: string } | undefined {
  if (commitment.windows === undefined || commitment.timezone === undefined) return undefined
  const instant = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), NIGHTLY_SCHEDULE.hour, NIGHTLY_SCHEDULE.minute))
  while (DAY_OF_UTC_INDEX[instant.getUTCDay()] !== DAY_OF_UTC_INDEX[NIGHTLY_SCHEDULE.utcDay] || instant.getTime() <= now.getTime()) instant.setUTCDate(instant.getUTCDate() + 1)
  let outside = 0
  let first: string | undefined
  for (let week = 0; week < SCHEDULE_WEEKS; week++) {
    const clock = clockIn(commitment.timezone, new Date(instant.getTime() + week * 7 * 24 * 60 * 60 * 1000))
    if (windowCovers(commitment.windows, clock.day, clock.minutes)) continue
    outside++
    first ??= clock.text
  }
  return outside === 0 || first === undefined ? undefined : { outside, weeks: SCHEDULE_WEEKS, first }
}

/**
 * What a service container of the lifecycle job is held to when its machine caps cores or memory: half of each cap, since the runner's own processes
 * need the other half, and at least half a core and 256 MB. Docker takes whole megabytes and a fraction of a core. Empty when the machine caps neither.
 */
export function serviceContainerOptions(commitment: RunnerCommitment | undefined): string {
  if (commitment === undefined) return ''
  const options: string[] = []
  if (commitment.maxCores !== undefined) options.push(`--cpus ${Math.max(0.5, commitment.maxCores / 2)}`)
  if (commitment.maxMemoryGb !== undefined) options.push(`--memory ${Math.max(256, Math.floor((commitment.maxMemoryGb * 1024) / 2))}m`)
  return options.join(' ')
}

/** What the developer should know about the commitments the workflow enforces, and about the ones it cannot. */
function commitmentWarnings(plan: CiWorkflowPlan, reading: CiPlacementReading, now: Date): string[] {
  const warnings: string[] = []
  for (const { label, commitment } of runnerCommitmentsOf(plan)) {
    const machine = reading.resources.machines.find((candidate) => candidate.label === label)
    if (machine === undefined) continue
    const caps = commitment.maxCores !== undefined || commitment.maxMemoryGb !== undefined
    // a Mac or a Windows machine is never a runner (the constraint runner-limits), so a runner here is a Linux machine, which systemd holds to its caps
    if (caps && machine.platform === 'linux')
      warnings.push(
        `${label} caps its cores or its memory: the runner's own processes are held to them by the service limits that sf ci machine join renders (sf ci machine verify ${label} says whether they are in effect), and the PostgreSQL service container of the lifecycle job is held to half of each cap (--cpus, --memory). Any other container a job starts (docker run, docker compose, a container action) runs under the Docker daemon, outside the cgroup of the runner service and so outside its limits.`
      )
    if (plan.places.nightly.type === 'runner' && plan.places.nightly.label === label) {
      const outside = scheduleOutsideWindows(commitment, now)
      if (outside !== undefined)
        warnings.push(
          `The nightly full suites run on ${label}, and the schedule of the workflow (${NIGHTLY_SCHEDULE.cron}, in UTC) is ${outside.first} on its clock, outside its windows (${(commitment.windows ?? []).map(windowText).join(' and ')}, ${commitment.timezone}) ${outside.outside === outside.weeks ? 'every week' : `on ${outside.outside} of the next ${outside.weeks} weeks (the clocks change)`}: the commitment job refuses that run, and it waits for a re-run inside a window. Nothing was moved. Change a window with sf ci machine commit ${label} --window, or change the schedule of the workflow by hand.`
        )
    }
  }
  return warnings
}

/** The checks of the workflow that stand for a heavy job, or for the refusal of a commitment: none of them may be a required check of a branch. */
export const NOT_REQUIRED_CHECKS = ['CI / Impact validation', 'CI / Lifecycle validation', 'CI / Commitment'] as const

/** The one check a branch requires: the gate that fails whenever the verdict is not a success. */
export const REQUIRED_CHECK = 'CI / Required gate'

/**
 * What to say about the required checks of the branches the pull requests go to, for a plan whose heavy jobs a commitment can hold back. A heavy job
 * that the commitment skips reports as skipped, which GitHub counts as a success for a required check, and the check of a refusal is only reported when
 * there is one: a branch that requires either lets a pull request through that was never validated, or waits for ever for a check nobody reports.
 * `checks` is what the branches require, `undefined` when GitHub could not be asked. A warning, never a refusal: the branch protection is the developer's.
 */
export function requiredCheckWarnings(plan: CiWorkflowPlan, checks: readonly string[] | undefined): string[] {
  if (!hasRunnerCommitment(plan)) return []
  if (checks === undefined)
    return [
      `The required checks of the branches the pull requests go to could not be read from GitHub: make sure only ${REQUIRED_CHECK} is required. A heavy job that a commitment holds back is skipped, and GitHub counts a skipped required check as a success.`
    ]
  const wrong = NOT_REQUIRED_CHECKS.filter((name) => checks.includes(name))
  if (wrong.length === 0) return []
  return [
    `${andList([...wrong])} ${wrong.length === 1 ? 'is' : 'are'} a required check of a branch the pull requests go to. A heavy job that a commitment holds back is skipped, and GitHub counts a skipped required check as a success, so a pull request could be merged without having been validated; the check of a refusal is reported only when the commitment refuses, so requiring it blocks every other pull request. Require ${REQUIRED_CHECK} only: it fails whenever the validation did not run.`
  ]
}
