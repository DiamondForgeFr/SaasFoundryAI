import chalk from 'chalk'

import type { LineLandMode, LineSyncMode } from '../types'
import { mergeFlagOf, type LandTarget, type LineLandRefusal } from './land'
import { plainText } from './render'

/**
 * `sf workflow line land` for a person (#1440): the plan, printed before anything is done, and the outcome of each step after.
 *
 * A branch, a pull request title, a ruleset name or a message of the forge is written by whoever pushed or named it: it reaches a terminal only through
 * `plainText`, which cannot let an escape sequence recolour, move or erase what is around it.
 */

export type LandStepState = 'done' | 'already' | 'skipped' | 'failed'

export interface LandStepResult {
  /** The name of the step in the report: `update`, `pull request`, `retarget`, `delete`, `manifest`. */
  step: string
  state: LandStepState
  /** What happened, as one line. */
  detail: string
}

export interface LandPlanView {
  target: LandTarget
  working: string
  /** `owner/repo`, from origin's URL. */
  repository: string
  landMode: LineLandMode
  syncMode: LineSyncMode
  /** What origin has for the line, `null` when the line is gone from origin. */
  lineTip: string | null
  workTip: string
  /** How the plan reads the line: where it stands against the working branch. */
  lineText: string
  /** What the final update does, `null` when there is none. */
  updateText: string | null
  /** The open pull requests into the line, by their own words (the title is written by whoever opened it). */
  into: Array<{ number: number; title: string; draft: boolean }>
  steps: string[]
  warnings: string[]
}

const WIDTH = 12
const row = (name: string, text: string): string => `  ${name.padEnd(WIDTH)}${text}`
const sub = (text: string): string => `    ${text}`

/** What `workflow.lines.land` makes of the working branch, for the plan. */
export function landingMethodText(mode: LineLandMode, working: string): string {
  return mode === 'merge'
    ? `merge (workflow.lines.land): one merge commit on ${working}, undone at once with git revert -m 1`
    : `rebase (workflow.lines.land): ${working} takes the commits of the line, linear history`
}

/** The plan of a landing, ending with a blank line. */
export function renderLandPlan(view: LandPlanView): string {
  const { target } = view
  const subject = target.kind === 'stream' ? `stream ${target.stream?.name ?? target.branch}` : `milestone ${target.version ?? target.branch}`
  const out: string[] = [
    '',
    `${chalk.bold(`Line land: ${plainText(subject)} (${plainText(target.branch)}) onto ${plainText(view.working)}`)}${chalk.gray(`  (repository ${plainText(view.repository)})`)}`,
    ''
  ]
  out.push(row('line', `${plainText(target.branch)}${view.lineTip === null ? '' : ` @ ${view.lineTip.slice(0, 7)} (origin)`}   ${plainText(view.lineText)}`))
  out.push(row('working', `${plainText(view.working)} @ ${view.workTip.slice(0, 7)} (origin)`))
  out.push(row('landing', plainText(landingMethodText(view.landMode, view.working))))
  if (view.updateText !== null) out.push(row('update', plainText(view.updateText)))
  if (view.into.length > 0) {
    out.push(row('into the line', ''))
    for (const pull of view.into)
      out.push(
        sub(`#${pull.number}${pull.draft ? ' (draft)' : ''}   ${plainText(pull.title)}   ${chalk.gray(`retargeted to ${plainText(view.working)} after the merge; their branches need a rebase`)}`)
      )
  }
  out.push(row('steps', ''))
  view.steps.forEach((step, index) => out.push(sub(`${index + 1}. ${plainText(step)}`)))
  if (view.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${view.warnings.length})`))
    for (const warning of view.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  out.push('')
  return out.join('\n')
}

/** A refusal: what was found, and what to do about it. Nothing was changed. */
export function renderLandRefusal(refusal: LineLandRefusal): string {
  return `\n${chalk.red(`❌ ${plainText(refusal.message)}`)}\n   ${chalk.gray('→')} ${plainText(refusal.remediation)}\n`
}

const PAINT: Record<LandStepState, (text: string) => string> = { done: chalk.green, already: chalk.gray, skipped: chalk.yellow, failed: chalk.red }

export interface LandWaiting {
  number: number
  url: string
  /** How to merge it, as the configuration names it. */
  mode: LineLandMode
  working: string
}

export interface LandOutcomeView {
  branch: string
  working: string
  results: LandStepResult[]
  /** The landing pull request waits for the developer's merge. */
  waiting: LandWaiting | null
  /** The line landed and its branch is deleted (now, or by an earlier run). */
  landed: boolean
  /** How the line reached the working branch, as the history shows it. */
  how: string | null
  warnings: string[]
  notes: string[]
  /** The order of the lines once the line is gone, or `null` when it was not read. */
  order: string | null
  /** The command to run again, with the same arguments. */
  rerun: string
}

/** The outcome of each step, in the order they ran, then what is left to do. Ends with a blank line. */
export function renderLandOutcome(view: LandOutcomeView): string {
  const failed = view.results.some((result) => result.state === 'failed')
  const headline = failed
    ? `Line land: ${plainText(view.branch)} is NOT complete`
    : view.waiting !== null
      ? `Line land: ${plainText(view.branch)} waits for the merge of #${view.waiting.number}`
      : view.landed
        ? `Line land: ${plainText(view.branch)} landed on ${plainText(view.working)} and is deleted`
        : `Line land: ${plainText(view.branch)}`
  const out: string[] = ['', chalk.bold(headline), '']
  const width = Math.max(...view.results.map((result) => result.step.length), 0)
  for (const result of view.results) out.push(`  ${result.step.padEnd(width)}  ${PAINT[result.state](result.state.padEnd(7))}  ${plainText(result.detail)}`)

  if (view.waiting !== null) {
    const { number, url, mode, working } = view.waiting
    out.push(
      '',
      `${url === '' ? `Pull request #${number}` : plainText(url)} is a draft, and nothing here merges it. Run the local pipeline on ${plainText(view.branch)}, take it out of draft, then merge it with the method of workflow.lines.land (${mode}):`,
      `  gh pr merge ${number} ${mergeFlagOf(mode)}`,
      `The GitHub button keeps the last method used: name it. Then run ${plainText(view.rerun)} again: it checks the merge, retargets the pull requests that still go into ${plainText(view.branch)} to ${plainText(working)}, and deletes the line.`
    )
  }
  if (view.landed && view.how !== null) out.push('', `It landed ${plainText(view.how)}.`)
  if (failed) out.push('', `Every step is idempotent: run ${plainText(view.rerun)} again once that is fixed, and each step already done answers "already".`)
  if (view.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${view.warnings.length})`))
    for (const warning of view.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  if (view.order !== null) out.push('', plainText(view.order))
  for (const note of view.notes) out.push('', plainText(note))
  out.push('')
  return out.join('\n')
}
