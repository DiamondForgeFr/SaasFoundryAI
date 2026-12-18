import chalk from 'chalk'

import { plainText } from './render'
import type { LineSyncPlan, LineSyncRefusal, LineSyncStep } from './sync'

/**
 * `sf workflow line sync` for a person (#1438): the plan, printed before anything is rewritten, and the outcome of each line after.
 *
 * What a branch, a title or a message of git or the forge holds is written by whoever pushed it: it reaches a terminal only through
 * `plainText`, which cannot let an escape sequence recolour, move or erase what is around it.
 */

const short = (sha: string | null): string => (sha === null ? '-' : sha.slice(0, 7))
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`
const cut = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text)

export interface SyncPlanView {
  plan: LineSyncPlan
  /** `owner/repo` from origin's URL; `null` when origin is not a repository of GitHub. */
  repository: string | null
  /** Commits of the release line the working branch lacks by content; `null` when there is no release line or it cannot be told. */
  releaseMissing: number | null
  /** What this clone holds that a rewrite leaves alone but a person should know: a worktree on a rewritten branch, unpushed commits on one. */
  localNotes: string[]
}

/** The plan of a sync, ending with a blank line. */
export function renderSyncPlan(view: SyncPlanView): string {
  const { plan } = view
  const width = Math.max(...plan.steps.map((step) => plainText(step.line).length), 8) + 2
  const out: string[] = [
    '',
    `${chalk.bold(`Line sync: ${plan.mode}`)} ${chalk.gray('(workflow.lines.sync)')}${view.repository === null ? '' : chalk.gray(`  (repository ${plainText(view.repository)})`)}`,
    ''
  ]

  const release = plan.steps.find((step) => step.kind === 'release')
  for (const step of plan.steps) {
    const name = plainText(step.line).padEnd(width)
    out.push(`  ${name}${describe(step, view, release?.line)}`)
    for (const ticket of step.tickets) {
      out.push(
        `  ${''.padEnd(width)}${chalk.gray('moves   ')} #${ticket.pr} ${plainText(ticket.head)}${ticket.draft ? ' (draft)' : ''}  ${chalk.gray(`${short(ticket.sha)} -> new`)}  ${chalk.gray(`"${plainText(cut(ticket.title, 50))}"`)}`
      )
    }
    for (const hand of step.byHand) {
      out.push(`  ${''.padEnd(width)}${chalk.yellow('by hand ')} #${hand.pr} ${plainText(hand.head)}  ${chalk.gray(plainText(hand.detail))}`)
    }
  }

  if (plan.rewrites.length > 0) {
    out.push('')
    if (plan.mode === 'rebase') {
      out.push(chalk.bold('Rewrites on origin'), `  Each branch is pushed with its own --force-with-lease=<branch>:<commit read above>, a line and its tickets together or not at all:`)
      out.push(`    ${plan.rewrites.map(plainText).join(', ')}`)
      out.push('  Pushing them runs again the CI of the lines and of the open pull requests into them.')
    } else {
      out.push(chalk.bold('Pushes to origin'), `  Each line is pushed as a fast-forward, with no force and no lease: ${plan.rewrites.map(plainText).join(', ')}`)
      out.push('  Pushing them runs again the CI of the lines.')
    }
    out.push('  The work is done in a scratch repository: this checkout, its branch and its local branches are not touched, and no hook runs.')
    if (plan.mode === 'rebase') {
      out.push(
        '  Other clones: whoever has one of these branches resets it after the sync (git fetch origin, then git reset --hard origin/<branch>),',
        '  or moves what they have not pushed with git rebase --onto origin/<branch> <old commit> <their branch>.'
      )
    }
  }
  for (const note of view.localNotes) out.push(`  In this clone: ${plainText(note)}`)
  for (const note of plan.notes) out.push('', plainText(note))

  if (plan.warnings.length > 0) {
    out.push('', chalk.bold(`Warnings (${plan.warnings.length})`))
    for (const warning of plan.warnings) out.push(`  ${chalk.yellow('!')} ${plainText(warning)}`)
  }
  out.push('')
  return out.join('\n')
}

function describe(step: LineSyncStep, view: SyncPlanView, releaseLine: string | undefined): string {
  const before = step.before === null ? '' : plainText(step.before)
  switch (step.action) {
    case 'never':
      return chalk.gray('release line, never rewritten')
    case 'check': {
      const missing = view.releaseMissing
      const holds =
        releaseLine === undefined || missing === null
          ? ''
          : missing === 0
            ? chalk.gray(`; holds every fix of ${plainText(releaseLine)} (by content)`)
            : chalk.yellow(`; lacks ${plural(missing, 'commit')} of ${plainText(releaseLine)} (by content)`)
      return `${chalk.gray('working branch, never rewritten')}${holds}`
    }
    case 'already':
      return chalk.gray(`already on ${before}`)
    case 'rebase':
      return `rebase onto ${before}   ${chalk.gray(`${short(step.oldSha)} -> new${step.replay === null ? '' : `; ${plural(step.replay, 'commit')} replayed`}`)}`
    case 'merge':
      return `merge ${before}   ${chalk.gray(`${short(step.oldSha)} -> new merge commit`)}`
  }
}

/** A refusal: what was found, and what to do about it. Nothing was changed. */
export function renderSyncRefusal(refusal: LineSyncRefusal): string {
  return `\n${chalk.red(`❌ ${plainText(refusal.message)}`)}\n   ${chalk.gray('→')} ${plainText(refusal.remediation)}\n`
}

export type SyncStepState = 'never' | 'checked' | 'already' | 'rebased' | 'merged' | 'conflict' | 'failed' | 'not-attempted'

/** One rewritten ref: what it was and what it became, for the report and for the undo. */
export interface SyncPushed {
  branch: string
  from: string
  to: string
}

export interface SyncStepResult {
  line: string
  state: SyncStepState
  detail: string
  pushed: SyncPushed[]
  conflict?: { branch: string; onto: string; files: string[]; commit: string | null; subject: string | null; oldSha: string | null }
}

const PAINT: Record<SyncStepState, (text: string) => string> = {
  never: chalk.gray,
  checked: chalk.gray,
  already: chalk.gray,
  rebased: chalk.green,
  merged: chalk.green,
  conflict: chalk.red,
  failed: chalk.red,
  'not-attempted': chalk.yellow
}

const LABEL: Record<SyncStepState, string> = {
  never: 'never',
  checked: 'checked',
  already: 'already',
  rebased: 'rebased',
  merged: 'merged',
  conflict: 'conflict',
  failed: 'failed',
  'not-attempted': 'not tried'
}

export interface SyncOutcomeView {
  mode: LineSyncPlan['mode']
  results: SyncStepResult[]
}

/** The outcome of each line in order, then what a person does next. Ends with a blank line. */
export function renderSyncOutcome(view: SyncOutcomeView): string {
  const stopped = view.results.some((result) => result.state === 'conflict' || result.state === 'failed')
  const out: string[] = ['', chalk.bold(stopped ? 'Line sync: stopped, the lines below it are NOT current' : 'Line sync: done'), '']
  const width = Math.max(...view.results.map((result) => plainText(result.line).length), 8) + 2
  for (const result of view.results) out.push(`  ${plainText(result.line).padEnd(width)}${PAINT[result.state](LABEL[result.state].padEnd(10))}${plainText(result.detail)}`)

  const pushed = view.results.flatMap((result) => result.pushed)
  if (pushed.length > 0) {
    out.push('', chalk.bold('Pushed to origin'))
    for (const ref of pushed) out.push(`  ${plainText(ref.branch)}   ${chalk.gray(`${short(ref.from)} -> ${short(ref.to)}`)}`)
    if (view.mode === 'rebase') {
      out.push('', '  To put one back (the old commits are still in this clone, in the reflog of origin/<branch>):')
      for (const ref of pushed) out.push(`    git push --force-with-lease=refs/heads/${plainText(ref.branch)}:${ref.to} origin ${ref.from}:refs/heads/${plainText(ref.branch)}`)
      out.push(
        '',
        '  Other clones: whoever has one of these branches resets it (git fetch origin, then git reset --hard origin/<branch>),',
        '  or moves what they have not pushed with git rebase --onto origin/<branch> <old commit> <their branch>.'
      )
    }
  }

  for (const result of view.results) {
    const conflict = result.conflict
    if (conflict === undefined) continue
    out.push(
      '',
      chalk.red(`Conflict on ${plainText(conflict.branch)} (replayed onto ${plainText(conflict.onto)})`),
      `  commit  ${conflict.commit === null ? 'unknown' : short(conflict.commit)}${conflict.subject === null ? '' : ` ${plainText(conflict.subject)}`}`,
      `  files   ${conflict.files.length === 0 ? 'unknown' : conflict.files.map(plainText).join(', ')}`,
      `  Nothing of ${plainText(result.line)} was pushed, and the lines after it were not tried.`,
      `  Resolve it where you work, in a worktree of its own: git fetch origin, then`,
      `    git worktree add <path> -b fix-${plainText(conflict.branch).replace(/[^A-Za-z0-9._-]/g, '-')} origin/${plainText(conflict.branch)}`,
      `    cd <path>, then git rebase ${view.mode === 'rebase' ? (conflict.oldSha === null ? `origin/${plainText(conflict.onto)}` : `--onto origin/${plainText(conflict.onto)} ${conflict.oldSha}`) : `origin/${plainText(conflict.onto)}`}`,
      `  fix the files, git rebase --continue, and push with the lease on what origin has now. Then run sf workflow line sync again:`,
      `  the lines before this one answer "already", and the cascade goes on from here.`
    )
  }

  if (stopped && !view.results.some((result) => result.conflict !== undefined)) {
    out.push('', 'A rerun finishes the rest: each line already current answers "already".')
  }
  out.push('')
  return out.join('\n')
}
