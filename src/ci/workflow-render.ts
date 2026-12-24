import { runnerToolsStep } from './machine-tools'
import { isGithubRunnerLabel } from './resources'
import type { CiPlace, CiWorkflowPlan, WorkflowKind } from './workflow-plan'
import { hasRunnerCommitment, isGateable, isGithubOnly, serviceContainerOptions } from './workflow-plan'

/**
 * The template of the GitHub workflow (`scaffolds/shared/validation/test.workflow.yml`), rendered for a plan (#1419).
 *
 * The template is **one** file that holds every render, so that what the validation does is written once. Comment markers say what is only there
 * when the work is placed, and what is only there when a lent machine commits to something the workflow enforces. The legacy render (no plan, or a
 * plan that leaves every kind on GitHub-hosted runners) removes them all and leaves exactly the bytes the template rendered before the placement
 * existed; a placed render whose runners commit to nothing leaves the bytes it had before the commitments were enforced (#1423):
 *
 * - a block, kept only in the placed render, its markers always removed:
 *     `# @ci:placed`
 *     ...
 *     `# @ci:end`
 * - a block, kept only when a runner commits to something the workflow enforces (`hasRunnerCommitment`), which implies the placed render:
 *     `# @ci:runner`
 *     ...
 *     `# @ci:end`
 * - a line, `<legacy text> # @ci:swap <placed text>`: the legacy render keeps the legacy text, the placed render the placed text, at the same
 *   indentation. A line may end with `# @ci:runner <runner text>` too, which is what a render with enforced commitments writes in its place; alone, as
 *   `<text> # @ci:runner <runner text>`, it keeps `<text>` in every other render.
 *
 * - a fragment that is written once and pasted where another job needs the very same lines (#1423: the commitment check that the heavy jobs repeat when they
 *   start, which is the same code as the job that opens the run, and never a copy that could drift):
 *     `# @ci:copy <name>` ... `# @ci:copy-end` keeps its lines where they are, and
 *     `# @ci:paste <name>` is replaced by those lines, at the same indentation. A paste that stands in a block (`placed`, `runner`) is filtered with it.
 *   Copies are resolved first of all, in every render, and leave no marker behind.
 *
 * - a line generated from the code, `# @ci:machine-tools`: the step that checks what a lent machine must have (`machine-tools.ts`), written at the indentation
 *   of the marker only for a plan that puts a kind on a runner, and removed with its block or otherwise (#1425).
 *
 * Every marker is a YAML comment where it stands between keys, and a line of text inside a block scalar (a script, a condition), so the template
 * stays a workflow GitHub (and a YAML reader) accepts as it is, which is how the specs of the workflow read it.
 */

const BLOCK_START = /^\s*# @ci:(placed|runner)\s*$/
const BLOCK_END = /^\s*# @ci:end\s*$/
const COPY_START = /^(\s*)# @ci:copy ([a-z][a-z-]*)\s*$/
const COPY_END = /^\s*# @ci:copy-end\s*$/
const PASTE = /^(\s*)# @ci:paste ([a-z][a-z-]*)\s*$/
const MACHINE_TOOLS = /^(\s*)# @ci:machine-tools\s*$/
const SWAP = /^(\s*)(.*?) # @ci:swap (.+)$/
const RUNNER_SWAP = /^(\s*)(.*?) # @ci:runner (.+)$/

/** What the baked values of the placed render stand for in the template. Each is written inside a single-quoted YAML string. */
const KIND_KEYS: Record<WorkflowKind, string> = { prReady: 'PR_READY', nightly: 'NIGHTLY', release: 'RELEASE' }

const GITHUB_RUNS_ON = '"ubuntu-latest"'

function placeName(place: CiPlace): 'github' | 'runner' | 'local' {
  return place.type === 'github' ? 'github' : place.type === 'runner' ? 'runner' : 'local'
}

/** What a job runs on, as the JSON the `runs-on` of a heavy job reads (`fromJSON`): a string, or the labels of a self-hosted runner. */
function runsOn(place: CiPlace): string {
  if (place.type !== 'runner') return GITHUB_RUNS_ON
  // the plan refuses such a label already; this is the last line before a `runs-on` that could send the work to a machine that is not the lent one (#1420)
  if (isGithubRunnerLabel(place.label)) throw new Error('The workflow cannot run on a label that GitHub gives to runners: another machine could take the work.')
  return JSON.stringify(['self-hosted', place.label])
}

/**
 * What the `commitment` job reads about the machine a kind runs on, as compact JSON of validated values only (a label, days and `HH:MM`, an IANA zone name, numbers),
 * or empty when that kind does not run on a machine that commits to a window, a load or a disk. The job parses it with `JSON.parse`, never in a shell.
 */
function commitmentJson(place: CiPlace): string {
  if (place.type !== 'runner' || !isGateable(place.commitment)) return ''
  const commitment = place.commitment
  if (commitment === undefined) return ''
  return JSON.stringify({
    label: place.label,
    ...(commitment.windows !== undefined ? { windows: commitment.windows.map((window) => ({ days: window.days, from: window.from, to: window.to })) } : {}),
    ...(commitment.windows !== undefined && commitment.timezone !== undefined ? { timezone: commitment.timezone } : {}),
    ...(commitment.maxLoadPerCore !== undefined ? { maxLoadPerCore: commitment.maxLoadPerCore } : {}),
    ...(commitment.maxDiskGb !== undefined ? { maxDiskGb: commitment.maxDiskGb } : {})
  })
}

/** The values the placed render bakes into the workflow, by placeholder. */
export function placedValues(plan: CiWorkflowPlan): Record<string, string> {
  const values: Record<string, string> = { CI_LOCAL_STATUSES_JSON: JSON.stringify(plan.localStatuses) }
  const enforced = hasRunnerCommitment(plan)
  for (const [kind, key] of Object.entries(KIND_KEYS) as [WorkflowKind, string][]) {
    values[`CI_PLACE_${key}`] = placeName(plan.places[kind])
    values[`CI_RUNS_ON_${key}`] = runsOn(plan.places[kind])
    if (!enforced) continue
    const place = plan.places[kind]
    values[`CI_COMMITMENT_${key}`] = commitmentJson(place)
    values[`CI_SERVICE_OPTIONS_${key}`] = place.type === 'runner' ? serviceContainerOptions(place.commitment) : ''
  }
  return values
}

/**
 * Resolves the fragments of the template: the lines between `# @ci:copy <name>` and `# @ci:copy-end` stay where they are, and each `# @ci:paste <name>` becomes
 * a copy of them. A paste stands at the indentation of its copy, a name is copied once, a copy is not open inside another, and a paste names a copy that exists:
 * anything else is a defect of the template, and the render refuses it instead of guessing.
 */
function resolveCopies(lines: readonly string[]): string[] {
  const fragments = new Map<string, { indent: string; lines: string[] }>()
  const kept: string[] = []
  let open: { name: string; indent: string; lines: string[] } | null = null
  for (const line of lines) {
    const start = COPY_START.exec(line)
    if (start !== null) {
      if (open !== null) throw new Error('The workflow template opens a copy inside a copy.')
      if (fragments.has(start[2])) throw new Error(`The workflow template copies ${start[2]} twice.`)
      open = { name: start[2], indent: start[1], lines: [] }
      continue
    }
    if (COPY_END.test(line)) {
      if (open === null) throw new Error('The workflow template closes a copy that is not open.')
      fragments.set(open.name, { indent: open.indent, lines: open.lines })
      open = null
      continue
    }
    open?.lines.push(line)
    kept.push(line)
  }
  if (open !== null) throw new Error('The workflow template leaves a copy open.')
  return kept.flatMap((line) => {
    const paste = PASTE.exec(line)
    if (paste === null) return [line]
    const fragment = fragments.get(paste[2])
    if (fragment === undefined) throw new Error(`The workflow template pastes ${paste[2]}, which it never copies.`)
    if (fragment.indent !== paste[1]) throw new Error(`The workflow template pastes ${paste[2]} at another indentation than it is copied at.`)
    return fragment.lines
  })
}

/**
 * The template for a plan. `undefined`, or a plan that leaves everything on GitHub, is the legacy render. The values are written inside
 * single-quoted YAML strings of the template, so one that holds a quote or a line break cannot be written, and the render refuses it.
 */
export function renderWorkflowTemplate(template: string, plan?: CiWorkflowPlan): string {
  const placed = plan !== undefined && !isGithubOnly(plan)
  const enforced = placed && hasRunnerCommitment(plan)
  const onRunner = placed && Object.values(plan.places).some((place) => place.type === 'runner')
  const out: string[] = []
  // the blocks that are open: a runner block may sit inside a placed one (what enforcing a commitment adds to a step that only a placed render has), nothing else nests
  const open: Array<'placed' | 'runner'> = []
  for (const line of resolveCopies(template.split('\n'))) {
    const start = BLOCK_START.exec(line)
    if (start !== null) {
      const kind = start[1] as 'placed' | 'runner'
      if (open.length > 0 && !(kind === 'runner' && open.length === 1 && open[0] === 'placed')) throw new Error('The workflow template nests a placed block in a placed block.')
      open.push(kind)
      continue
    }
    if (BLOCK_END.test(line)) {
      if (open.length === 0) throw new Error('The workflow template closes a placed block that is not open.')
      open.pop()
      continue
    }
    if (open.includes('placed') && !placed) continue
    if (open.includes('runner') && !enforced) continue
    const tools = MACHINE_TOOLS.exec(line)
    if (tools !== null) {
      if (onRunner) out.push(...runnerToolsStep().map((text) => `${tools[1]}${text}`))
      continue
    }
    const runner = RUNNER_SWAP.exec(line)
    if (runner !== null && enforced) {
      out.push(`${runner[1]}${runner[3]}`)
      continue
    }
    const text = runner === null ? line : `${runner[1]}${runner[2]}`
    const swap = SWAP.exec(text)
    if (swap === null) out.push(text)
    else out.push(placed ? `${swap[1]}${swap[3]}` : `${swap[1]}${swap[2]}`)
  }
  if (open.length > 0) throw new Error('The workflow template leaves a placed block open.')
  const text = out.join('\n')
  if (!placed) return text

  const values = placedValues(plan)
  for (const [key, value] of Object.entries(values)) if (/['\r\n]/.test(value)) throw new Error(`${key} cannot be written into the workflow: it holds a quote or a line break.`)
  return text.replace(/\{\{(CI_(?:PLACE|RUNS_ON|COMMITMENT|SERVICE_OPTIONS)_[A-Z_]+|CI_LOCAL_STATUSES_JSON)\}\}/g, (match, key: string) => {
    const value = values[key]
    if (value === undefined) throw new Error(`The workflow template names ${match}, which the plan does not give.`)
    return value
  })
}
