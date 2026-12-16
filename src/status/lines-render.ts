import chalk from 'chalk'

import { lineBefore } from '../lines/distance'
import type { LineIssue, LineIssueSeverity } from '../lines/resolve'
import { plainText } from '../lines/render'
import type { StatusLine, StatusLines, StatusLinesReport } from './lines'

/**
 * The lines of the project in the human and the agent-friendly status (#1442, FR-LINES-011): one line per line, in release order, then
 * what is wrong with the order. One text builder serves both outputs, so that what a person reads and what an agent reads cannot differ.
 *
 * A branch, a milestone title, a pull request title and an adapter message are written by whoever pushed or opened them: they reach the
 * terminal and the agent's context only through `plainText`, cut to a length no name needs. A pull request title is shown to a person,
 * never to an agent, whose report names the pull requests by number.
 */

const MAX_NAME = 80
const MAX_MESSAGE = 300
/** More pull requests than this into one line are counted, not listed. */
const MAX_LISTED_PULL_REQUESTS = 5

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const name = (text: string): string => clip(plainText(text), MAX_NAME)
const message = (text: string): string => clip(plainText(text), MAX_MESSAGE)
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

/** The heading of the section in both outputs. */
export const LINES_HEADING = 'Lines'

function milestoneFact(report: StatusLinesReport, line: StatusLine): string | undefined {
  if (line.stream !== null) {
    const owned = line.stream.milestones.length > 0 ? ` (milestones ${line.stream.milestones.map(name).join(', ')})` : ''
    return `stream ${name(line.stream.label)}${owned}`
  }
  if (line.milestone !== null) return `milestone ${name(line.milestone.title)}, ${line.milestone.dueOn === null ? 'no due date' : `due ${line.milestone.dueOn}`}`
  // a read that found no milestone for the working branch says so; one that read nothing has nothing to say
  return line.kind === 'working' && report.sources.milestones === 'read' ? 'no active milestone' : undefined
}

/** Where the branch is, said only when it is not both here and on `origin`; a repository with no `origin` has every branch here only, which says nothing. */
function whereFact(report: StatusLinesReport, line: StatusLine): string | undefined {
  if (line.where.length === 0) return 'branch not created yet'
  if (report.sources.branches.remote !== null && line.where.length === 1) return `${line.where[0]} only`
  return undefined
}

/** How far the line is from the one before it, by content: `3 commits behind rc-1.6.0, 2 ahead`, `not behind develop`. */
function distanceFact(report: StatusLinesReport, index: number): string | undefined {
  const beforeIndex = lineBefore(report.lines, index)
  if (beforeIndex === null) return undefined
  const line = report.lines[index]
  const before = name(report.lines[beforeIndex].branch)
  if (line.behind === null || line.ahead === null) return `distance from ${before} unknown`
  const behind = line.behind === 0 ? `not behind ${before}` : `${plural(line.behind, 'commit')} behind ${before}`
  return line.ahead === 0 ? behind : `${behind}, ${line.ahead} ahead`
}

function pullRequestsFact(line: StatusLine, withTitles: boolean): string {
  if (line.pullRequests === null) return 'open PRs: not read'
  if (line.pullRequests.length === 0) return 'open PRs: none'
  const listed = line.pullRequests.slice(0, MAX_LISTED_PULL_REQUESTS).map((pullRequest) => {
    const title = withTitles ? ` ${clip(plainText(pullRequest.title), MAX_NAME)}` : ''
    return `#${pullRequest.number}${pullRequest.draft ? ' (draft)' : ''}${title}`
  })
  const more = line.pullRequests.length - listed.length
  return `open PRs: ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** The facts of one line, without its kind and its branch. */
function lineFacts(report: StatusLinesReport, index: number, withTitles: boolean): string {
  const line = report.lines[index]
  return [milestoneFact(report, line), whereFact(report, line), distanceFact(report, index), pullRequestsFact(line, withTitles)].filter((fact): fact is string => fact !== undefined).join('; ')
}

/** What is said once for the whole section: nothing was asked of the network, or the pull requests could not be read. */
function sectionNotes(report: StatusLinesReport): string[] {
  const { milestones, pullRequests } = report.sources
  if (milestones === 'offline') {
    return ['--no-network: the milestones and the open pull requests were not asked, so the lines are deduced from the branch names, in version order, and none is confirmed']
  }
  return pullRequests.source === 'read' ? [] : [`the open pull requests were not read (${message(pullRequests.detail ?? pullRequests.source)})`]
}

/**
 * The issues of the report that belong in a status: the errors and the warnings, the order warnings among them. The information is left to
 * `sf workflow line list`, and so is the notice that the milestones were not asked, which the notes of the section already say once.
 */
export function statusLineIssues(report: StatusLinesReport): LineIssue[] {
  return report.issues.filter((issue) => issue.severity !== 'info' && !(issue.code === 'milestones-unavailable' && issue.reason === 'offline'))
}

const SEVERITY_ICON: Record<Exclude<LineIssueSeverity, 'info'>, string> = { error: '✗', warning: '⚠' }
const SEVERITY_WORD: Record<Exclude<LineIssueSeverity, 'info'>, string> = { error: 'fail', warning: 'warn' }
const PAINT: Record<Exclude<LineIssueSeverity, 'info'>, (text: string) => string> = { error: chalk.red, warning: chalk.yellow }

const severityOf = (issue: LineIssue): Exclude<LineIssueSeverity, 'info'> => (issue.severity === 'error' ? 'error' : 'warning')

/** The section for a person: one indented line per line, then the notes and the issues with what to do about each. */
export function renderLinesHuman(lines: StatusLines): string[] {
  const out: string[] = ['', chalk.bold(LINES_HEADING)]
  if ('error' in lines) return [...out, `  ${chalk.red('✗')} unreadable (${message(lines.error)})`]
  lines.lines.forEach((line, index) => out.push(`  ${chalk.bold(plainText(line.kind))} ${name(line.branch)}: ${lineFacts(lines, index, true)}`))
  for (const note of sectionNotes(lines)) out.push(`  ${chalk.gray(note)}`)
  for (const issue of statusLineIssues(lines)) {
    const severity = severityOf(issue)
    out.push(`  ${PAINT[severity](SEVERITY_ICON[severity])} ${plainText(issue.code)} — ${message(issue.message)}`, `      ${chalk.gray('→')} ${message(issue.remediation)}`)
  }
  return out
}

/** The section for an agent: one bullet per line, in release order, then the notes and the issues, shaped like the preconditions. */
export function renderLinesAgent(lines: StatusLines): string[] {
  const out: string[] = [`## ${LINES_HEADING}`]
  if ('error' in lines) return [...out, `- unreadable (${message(lines.error)})`]
  lines.lines.forEach((line, index) => out.push(`- ${plainText(line.kind)} ${name(line.branch)}: ${lineFacts(lines, index, false)}`))
  for (const note of sectionNotes(lines)) out.push(`- note: ${note}`)
  for (const issue of statusLineIssues(lines)) {
    out.push(`- [${SEVERITY_WORD[severityOf(issue)]}] ${plainText(issue.code)} — ${message(issue.message)}`, `  - remediation: ${message(issue.remediation)}`)
  }
  return out
}
