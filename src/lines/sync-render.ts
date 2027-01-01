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
      out.push(
        chalk.bold('Pushes to origin'),
        `  Each line is pushed as a fast-forward, with no force, and with the lease of the commit read above (--force-with-lease=<branch>:<commit>): ${plan.rewrites.map(plainText).join(', ')}`
      )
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
    case 'restack':
      return `already on ${before}; ${plural(step.tickets.length, 'ticket branch')} built on its old commits ${step.tickets.length === 1 ? 'moves' : 'move'} onto it`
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

export type SyncStepState = 'never' | 'checked' | 'already' | 'restacked' | 'rebased' | 'merged' | 'conflict' | 'failed' | 'not-attempted'

/** One rewritten ref: what it was and what it became, for the report and for the undo. */
export interface SyncPushed {
  branch: string
  from: string
  to: string
}

/** Where a conflict stopped a replay: the branch, what it was replayed onto, and what git said. */
export interface SyncConflict {
  branch: string
  onto: string
  files: string[]
  /** A rebase: the commit of the branch that does not replay. A merge: the commit being merged in (a merge conflicts as a whole). */
  commit: string | null
  subject: string | null
  /** The commit the branch was built on, for `git rebase --onto`; `null` when it is replayed by content. */
  oldSha: string | null
}

/** A ticket branch whose replay conflicted: it was left out of the push, and stays on the old commits of its line, which is on origin by now. */
export interface SyncLeftTicket extends SyncConflict {
  pr: number
}

export interface SyncStepResult {
  line: string
  state: SyncStepState
  detail: string
  pushed: SyncPushed[]
  /** A conflict that stopped the cascade at this line: nothing of the line was pushed. */
  conflict?: SyncConflict
  /** Ticket branches that conflicted, and were left for the person: the line and its other ticket branches were pushed. */
  left?: SyncLeftTicket[]
}

const PAINT: Record<SyncStepState, (text: string) => string> = {
  never: chalk.gray,
  checked: chalk.gray,
  already: chalk.gray,
  restacked: chalk.green,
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
  restacked: 'restacked',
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

const branchWord = (branch: string): string => plainText(branch).replace(/[^A-Za-z0-9._-]/g, '-')

/** The rebase of a branch by hand: onto what origin has for `onto`, from the commit the branch was built on when it is known, else by content. */
const rebaseCommand = (conflict: SyncConflict): string =>
  `git rebase ${conflict.oldSha === null ? `origin/${plainText(conflict.onto)}` : `--onto origin/${plainText(conflict.onto)} ${conflict.oldSha}`}`

/** Where a person works the conflict out: a worktree of its own, never the checkout that is shared. */
const worktreeSteps = (branch: string, command: string): string[] => [
  `  Resolve it where you work, in a worktree of its own: git fetch origin, then`,
  `    git worktree add <path> -b fix-${branchWord(branch)} origin/${plainText(branch)}`,
  `    cd <path>, then ${command}`
]

/** A conflict that stopped the cascade at a line: what was replayed, where, and what a person does before running the command again. */
function stoppedBlock(result: SyncStepResult, conflict: SyncConflict, mode: LineSyncPlan['mode']): string[] {
  const merge = mode === 'merge'
  const head = merge
    ? `Conflict on ${plainText(conflict.branch)} (${plainText(conflict.onto)} merged into it)`
    : `Conflict on ${plainText(conflict.branch)} (replayed onto ${plainText(conflict.onto)})`
  const what = `${conflict.commit === null ? 'unknown' : short(conflict.commit)}${conflict.subject === null ? '' : ` ${plainText(conflict.subject)}`}`
  return [
    '',
    chalk.red(head),
    // a rebase stops at one commit of the branch; a merge conflicts as a whole, and the commit it names is the one that is merged in
    merge ? `  merging ${what}  (the tip of ${plainText(conflict.onto)})` : `  commit  ${what}`,
    `  files   ${conflict.files.length === 0 ? 'unknown' : conflict.files.map(plainText).join(', ')}`,
    `  Nothing of ${plainText(result.line)} was pushed, and the lines after it were not tried.`,
    ...worktreeSteps(conflict.branch, merge ? `git merge origin/${plainText(conflict.onto)}` : rebaseCommand(conflict)),
    merge
      ? `  fix the files, git commit (the merge), and push it as a fast-forward: git push origin HEAD:${plainText(conflict.branch)}. Then run sf workflow line sync again:`
      : `  fix the files, git rebase --continue, and push with the lease on what origin has now. Then run sf workflow line sync again:`,
    merge
      ? `  the lines before this one answer "already", and the cascade goes on from here.`
      : `  the lines before this one answer "already", so does this one, and the ticket branches that are still on its old commits are moved onto it (this clone finds them by the reflog of origin/${plainText(conflict.branch)}).`
  ]
}

/** A ticket branch that conflicted and was left out of the push: its line is on origin, so the commands below are valid now. */
function leftBlock(line: string, ticket: SyncLeftTicket): string[] {
  const what = `${ticket.commit === null ? 'unknown' : short(ticket.commit)}${ticket.subject === null ? '' : ` ${plainText(ticket.subject)}`}`
  return [
    '',
    chalk.yellow(`Left for you: ${plainText(ticket.branch)} (#${ticket.pr}) conflicts when replayed onto ${plainText(ticket.onto)}`),
    `  commit  ${what}`,
    `  files   ${ticket.files.length === 0 ? 'unknown' : ticket.files.map(plainText).join(', ')}`,
    `  ${plainText(line)} and its other ticket branches are on origin: this branch stays on the old commits of ${plainText(ticket.onto)} until you move it.`,
    ...worktreeSteps(ticket.branch, rebaseCommand(ticket)),
    `  fix the files, git rebase --continue, and push with the lease on what origin has now. Running sf workflow line sync again finds it while it is on the old commits.`
  ]
}

/** The outcome of each line in order, then what a person does next. Ends with a blank line. */
export function renderSyncOutcome(view: SyncOutcomeView): string {
  const stopped = view.results.some((result) => result.state === 'conflict' || result.state === 'failed')
  const left = view.results.some((result) => (result.left ?? []).length > 0)
  const title = stopped ? 'Line sync: stopped, the lines below it are NOT current' : left ? 'Line sync: done, but a ticket branch is left for you' : 'Line sync: done'
  const out: string[] = ['', chalk.bold(title), '']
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
    for (const ticket of result.left ?? []) out.push(...leftBlock(result.line, ticket))
    if (result.conflict !== undefined) out.push(...stoppedBlock(result, result.conflict, view.mode))
  }

  if (stopped && !view.results.some((result) => result.conflict !== undefined)) {
    out.push('', 'A rerun finishes the rest: each line already current answers "already".')
  }
  out.push('')
  return out.join('\n')
}
