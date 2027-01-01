import chalk from 'chalk'

import type { LineMovePlan, LineMoveRefusal, MoveCase, MoveStepId } from './move'
import { plainText } from './render'
import { showTicket } from '../workflow/ticket-key'

/**
 * `sf workflow line move` for a person (#1439): the plan, printed before anything is done, and the outcome of each step after.
 *
 * What a title, a branch, a label or a milestone holds is written by whoever made it: it reaches a terminal only through `plainText`, which cannot let an
 * escape sequence recolour, move or erase what is around it.
 */

export type MoveStepState = 'done' | 'already' | 'skipped' | 'failed'

export interface MoveStepResult {
  id: MoveStepId
  state: MoveStepState
  /** What happened, as one line. */
  detail: string
}

export interface MovePlanView {
  plan: LineMovePlan
  /** `owner/repo`, from origin's URL; `null` when origin is not a repository of GitHub. */
  repository: string | null
  /** The tip of the target line, as origin has it. */
  targetSha: string | null
  /** The commit the cherry-pick made in the scratch repository, when the plan applies work again; `null` otherwise. */
  trialSha: string | null
  dryRun: boolean
}

const WIDTH = 10
const row = (name: string, text: string): string => `  ${name.padEnd(WIDTH)}${text}`
const sub = (text: string): string => `    ${text}`

const CASE_TEXT: Record<MoveCase, string> = {
  milestone: 'only the milestone changes: there is no work to move',
  retarget: 'the open pull request is retargeted to the new line',
  'cherry-pick': 'the merged work is applied again on the new line, on a new branch with a new draft pull request'
}

/** The plan of a move, ending with a blank line. */
export function renderMovePlan(view: MovePlanView): string {
  const { plan } = view
  const id = showTicket(plan.ticket.number)
  const state = [plan.ticket.state, plan.ticket.status].filter((part): part is string => part !== null && part !== '').join(', ')
  const out: string[] = [
    '',
    `${chalk.bold(`Line move: ${id} to ${plainText(plan.target.milestone)}`)}${view.repository === null ? '' : chalk.gray(`  (repository ${plainText(view.repository)})`)}${view.dryRun ? chalk.gray('  (dry run)') : ''}`,
    '',
    row('ticket', `${id} ${plainText(JSON.stringify(plan.ticket.title))} (${plainText(state)}), in ${plainText(plan.ticket.milestone ?? 'no milestone')}`),
    row('work', plainText(plan.work)),
    row('from', plan.source === null ? chalk.gray('no line: the ticket has no work') : plainText(plan.source)),
    row('to', plan.target.line === null ? chalk.gray('no line for this milestone') : `${plainText(plan.target.line)}${view.targetSha === null ? '' : ` @ ${view.targetSha.slice(0, 7)}`} (origin)`),
    row('case', CASE_TEXT[plan.case])
  ]
  if (plan.branch !== null) {
    out.push(
      row(
        'branch',
        `${plainText(plan.branch.name)}   ${plan.branch.exists ? 'already on origin with the work: nothing is pushed' : `new on origin; created only if it does not exist${view.trialSha === null ? '' : `, at ${view.trialSha.slice(0, 7)} once the cherry-pick applied cleanly in a scratch repository`}`}`
      )
    )
  }
  out.push(row('checks', ''))
  for (const check of plan.checks) out.push(sub(plainText(check)))
  out.push(row('steps', ''))
  plan.steps.forEach((step, index) => out.push(sub(`${index + 1}. ${plainText(step.text)}${step.already ? chalk.gray('   (already in place)') : ''}`)))
  if (plan.children.staying.length > 0) {
    out.push(row('children', 'not moved: each has its own line'))
    for (const child of plan.children.staying)
      out.push(sub(`${showTicket(child.number)} ${plainText(JSON.stringify(child.title))} (${plainText(child.status ?? 'no status')}), in ${plainText(child.milestone ?? 'no milestone')}`))
  }
  if (plan.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${plan.warnings.length})`))
    for (const warning of plan.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  out.push('')
  return out.join('\n')
}

/** A refusal: what was found, and what to do about it. Nothing was changed. */
export function renderMoveRefusal(refusal: LineMoveRefusal): string {
  return `\n${chalk.red(`❌ ${plainText(refusal.message)}`)}\n   ${chalk.gray('→')} ${plainText(refusal.remediation)}\n`
}

const PAINT: Record<MoveStepState, (text: string) => string> = { done: chalk.green, already: chalk.gray, skipped: chalk.yellow, failed: chalk.red }

export interface MoveOutcomeView {
  ticket: string
  milestone: string
  results: MoveStepResult[]
  warnings: string[]
  /** The command to run again, with the same arguments. */
  rerun: string
  /** What a person does by hand for a step that failed, one command or sentence each. */
  todo: string[]
}

/** The outcome of each step, in the order they ran, then what is left to do. Ends with a blank line. */
export function renderMoveOutcome(view: MoveOutcomeView): string {
  const failed = view.results.some((result) => result.state === 'failed')
  const out: string[] = [
    '',
    chalk.bold(failed ? `Line move: ${showTicket(view.ticket)} is NOT completely moved to ${plainText(view.milestone)}` : `Line move: ${showTicket(view.ticket)} to ${plainText(view.milestone)}`),
    ''
  ]
  const width = Math.max(...view.results.map((result) => result.id.length), 0)
  for (const result of view.results) out.push(`  ${result.id.padEnd(width)}  ${PAINT[result.state](result.state.padEnd(7))}  ${plainText(result.detail)}`)
  if (failed) {
    for (const line of view.todo) out.push('', plainText(line))
    out.push('', `Every step is idempotent: run ${plainText(view.rerun)} again once that is fixed, and each step already done answers "already".`)
  }
  if (view.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${view.warnings.length})`))
    for (const warning of view.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  out.push('')
  return out.join('\n')
}
