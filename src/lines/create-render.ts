import chalk from 'chalk'

import type { LineCreatePlan, LineCreateRefusal } from './create'
import type { ProtectionOutcome, ProtectionPlan } from './protection'
import { plainText } from './render'

/**
 * `sf workflow line create` for a person (#1437): the plan, printed before anything is done, and the outcome of each step after.
 *
 * What a branch, a milestone title, a ruleset name or a message of the forge holds is written by whoever pushed or named it: it
 * reaches a terminal only through `plainText`, which cannot let an escape sequence recolour, move or erase what is around it.
 */

export type StepId = 'protection' | 'push' | 'label' | 'manifest'
export type StepState = 'done' | 'already' | 'skipped' | 'failed'

export interface PlannedStep {
  id: StepId
  /** What it will do, in a sentence for the numbered list of the plan. */
  text: string
}

export interface StepResult {
  id: StepId
  state: StepState
  /** What happened, as one line. */
  detail: string
}

export interface CreatePlanView {
  plan: LineCreatePlan
  /** `owner/repo`, from origin's URL; `null` when origin is not a repository of GitHub. */
  repository: string | null
  /** The commit the line is cut at (`origin/<base>` as of the fetch); `null` when nothing is cut. */
  baseSha: string | null
  protection: ProtectionPlan
  steps: PlannedStep[]
  /** The manifest file this checkout holds, for a stream. */
  manifestPath: string
}

const WIDTH = 12
const row = (name: string, text: string): string => `  ${name.padEnd(WIDTH)}${text}`
const sub = (text: string): string => `    ${text}`

const KIND_TITLE = { milestone: 'milestone', stream: 'stream', freeze: 'freeze' } as const

/** The plan of a creation, ending with a blank line. */
export function renderCreatePlan(view: CreatePlanView): string {
  const { plan, protection } = view
  const subject = plan.kind === 'stream' ? (plan.stream?.name ?? '') : (plan.version ?? '')
  const out: string[] = [
    '',
    `${chalk.bold(`Line create: ${KIND_TITLE[plan.kind]} ${plainText(subject)}`)}${view.repository === null ? '' : chalk.gray(`  (repository ${plainText(view.repository)})`)}`,
    ''
  ]

  if (plan.base !== null) {
    out.push(row('base', `${plainText(plan.base)}${view.baseSha === null ? '' : ` @ ${view.baseSha.slice(0, 7)}`} (origin)   ${chalk.gray(plainText(plan.baseReason))}`))
  } else {
    out.push(row('base', chalk.gray(`none: ${plainText(plan.baseReason)}`)))
  }
  out.push(
    row('branch', `${plainText(plan.branch)}   ${plan.branchExists ? 'already on origin: nothing is pushed' : 'new on origin; pushing it can start the CI workflows that run on this branch name'}`)
  )

  if (plan.stream !== null) {
    out.push(row('label', `${plainText(plan.stream.label)}   created in the ticket tool, through its adapter, if it is missing`))
    out.push(
      row(
        'manifest',
        plan.stream.declared
          ? `workflow.lines.streams already declares ${plainText(plan.stream.name)}`
          : `workflow.lines.streams += { name: ${plainText(plan.stream.name)}, label: ${plainText(plan.stream.label)} } in ${plainText(view.manifestPath)} of this checkout; written, never committed`
      )
    )
  }

  out.push(row('protection', protection.unsupported === null ? '' : chalk.yellow(plainText(protection.unsupported))).trimEnd())
  for (const line of protection.lines) out.push(sub(`${plainText(line.subject)}   ${plainText(line.text)}   ${chalk.gray(plainText(line.detail))}`))

  if (protection.actions.length > 0) {
    const admin = protection.admin === 'yes' ? chalk.green('yes') : protection.admin === 'no' ? chalk.red('no') : chalk.yellow('unknown')
    out.push(
      row('admin', `${admin}   changing a ruleset of the repository needs admin on it${protection.admin === 'no' ? ': these writes will not be made, and the command to run is printed after' : ''}`)
    )
    out.push(row('writes', ''))
    for (const action of protection.actions) out.push(sub(`${plainText(action.call)}   ${chalk.gray(`ruleset "${plainText(action.name)}"`)}`))
  }

  out.push(row('steps', ''))
  view.steps.forEach((step, index) => out.push(sub(`${index + 1}. ${plainText(step.text)}`)))

  if (protection.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${protection.warnings.length})`))
    for (const warning of protection.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  out.push('')
  return out.join('\n')
}

/** A refusal: what was found, and what to do about it. Nothing was changed. */
export function renderRefusal(refusal: LineCreateRefusal): string {
  return `\n${chalk.red(`❌ ${plainText(refusal.message)}`)}\n   ${chalk.gray('→')} ${plainText(refusal.remediation)}\n`
}

const PAINT: Record<StepState, (text: string) => string> = { done: chalk.green, already: chalk.gray, skipped: chalk.yellow, failed: chalk.red }

const STEP_NAME: Record<StepId, string> = { protection: 'protection', push: 'push', label: 'label', manifest: 'manifest' }

export interface CreateOutcomeView {
  branch: string
  results: StepResult[]
  /** What an administrator runs, when the protection could not be applied: the reason, the file with the ruleset, the commands. */
  failure: ProtectionOutcome['failure']
  /** The protection step did not leave the line as required: the line exists, and this says what is missing. */
  protectionState: ProtectionOutcome['state'] | null
  warnings: string[]
  notes: string[]
  /** The command to run again, with the same arguments. */
  rerun: string
}

/** The outcome of each step, in the order they ran, then what is left to do. Ends with a blank line. */
export function renderCreateOutcome(view: CreateOutcomeView): string {
  const failed = view.results.some((result) => result.state === 'failed')
  const out: string[] = ['', chalk.bold(failed ? `Line create: ${plainText(view.branch)} is NOT complete` : `Line create: ${plainText(view.branch)}`), '']
  const width = Math.max(...view.results.map((result) => STEP_NAME[result.id].length), 0)
  for (const result of view.results) out.push(`  ${STEP_NAME[result.id].padEnd(width)}  ${PAINT[result.state](result.state.padEnd(7))}  ${plainText(result.detail)}`)

  if (view.failure !== null) {
    out.push('', chalk.red(`Why: ${plainText(view.failure.reason)}`))
    if (view.failure.commands.length > 0) {
      out.push('', 'An administrator of the repository runs:')
      for (const command of view.failure.commands) out.push(`  ${plainText(command)}`)
      if (view.failure.file !== null) out.push('', `The ruleset to create is in ${plainText(view.failure.file)} (written for this run only; delete it afterwards).`)
    }
  }
  if (failed) out.push('', `Every step is idempotent: run ${plainText(view.rerun)} again once that is fixed (with an admin token, for the protection), and each step already done answers "already".`)
  if (view.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${view.warnings.length})`))
    for (const warning of view.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  for (const note of view.notes) out.push('', plainText(note))
  out.push('')
  return out.join('\n')
}
