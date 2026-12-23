import { isGithubRunnerLabel } from './resources'
import type { CiPlace, CiWorkflowPlan, WorkflowKind } from './workflow-plan'
import { isGithubOnly } from './workflow-plan'

/**
 * The template of the GitHub workflow (`scaffolds/shared/validation/test.workflow.yml`), rendered for a plan (#1419).
 *
 * The template is **one** file that holds both renders, so that what the validation does is written once. Two comment markers say what is
 * only there when the work is placed, and the legacy render (no plan, or a plan that leaves every kind on GitHub-hosted runners) removes them
 * and leaves exactly the bytes the template rendered before the placement existed:
 *
 * - a block, kept only in the placed render, its markers always removed:
 *     `# @ci:placed`
 *     ...
 *     `# @ci:end`
 * - a line, `<legacy text> # @ci:swap <placed text>`: the legacy render keeps the legacy text, the placed render the placed text, at the same
 *   indentation.
 *
 * Both markers are YAML comments, so the template stays a workflow GitHub (and a YAML reader) accepts as it is, which is how the specs of the
 * workflow read it.
 */

const BLOCK_START = /^\s*# @ci:placed\s*$/
const BLOCK_END = /^\s*# @ci:end\s*$/
const SWAP = /^(\s*)(.*?) # @ci:swap (.+)$/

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

/** The values the placed render bakes into the workflow, by placeholder. */
export function placedValues(plan: CiWorkflowPlan): Record<string, string> {
  const values: Record<string, string> = { CI_LOCAL_STATUSES_JSON: JSON.stringify(plan.localStatuses) }
  for (const [kind, key] of Object.entries(KIND_KEYS) as [WorkflowKind, string][]) {
    values[`CI_PLACE_${key}`] = placeName(plan.places[kind])
    values[`CI_RUNS_ON_${key}`] = runsOn(plan.places[kind])
  }
  return values
}

/**
 * The template for a plan. `undefined`, or a plan that leaves everything on GitHub, is the legacy render. The values are written inside
 * single-quoted YAML strings of the template, so one that holds a quote or a line break cannot be written, and the render refuses it.
 */
export function renderWorkflowTemplate(template: string, plan?: CiWorkflowPlan): string {
  const placed = plan !== undefined && !isGithubOnly(plan)
  const out: string[] = []
  let inBlock = false
  for (const line of template.split('\n')) {
    if (BLOCK_START.test(line)) {
      if (inBlock) throw new Error('The workflow template nests a placed block in a placed block.')
      inBlock = true
      continue
    }
    if (BLOCK_END.test(line)) {
      if (!inBlock) throw new Error('The workflow template closes a placed block that is not open.')
      inBlock = false
      continue
    }
    if (inBlock && !placed) continue
    const swap = SWAP.exec(line)
    if (swap === null) out.push(line)
    else out.push(placed ? `${swap[1]}${swap[3]}` : `${swap[1]}${swap[2]}`)
  }
  if (inBlock) throw new Error('The workflow template leaves a placed block open.')
  const text = out.join('\n')
  if (!placed) return text

  const values = placedValues(plan)
  for (const [key, value] of Object.entries(values)) if (/['\r\n]/.test(value)) throw new Error(`${key} cannot be written into the workflow: it holds a quote or a line break.`)
  return text.replace(/\{\{(CI_(?:PLACE|RUNS_ON)_[A-Z_]+|CI_LOCAL_STATUSES_JSON)\}\}/g, (match, key: string) => {
    const value = values[key]
    if (value === undefined) throw new Error(`The workflow template names ${match}, which the plan does not give.`)
    return value
  })
}
