import chalk from 'chalk'

import type { Line, LineIssue, LineIssueSeverity, LinesReport } from './resolve'

/**
 * `sf workflow line list` for a person (#1433): one row per line, in release order, then the issues by severity, each
 * with what to do about it. The JSON is the same report, unchanged.
 */

const HEADINGS: Record<LineIssueSeverity, string> = { error: 'Errors', warning: 'Warnings', info: 'Information' }
const PAINT: Record<LineIssueSeverity, (text: string) => string> = { error: chalk.red, warning: chalk.yellow, info: chalk.gray }

const NONE = '-'

interface Row {
  order: string
  kind: string
  branch: string
  milestone: string
  due: string
  where: string
}

function rowOf(line: Line): Row {
  // a line that is not confirmed by a milestone says so with a ?, which the legend explains
  const order = line.order === null ? NONE : `${line.order}${line.confirmed ? '' : '?'}`
  return {
    order,
    kind: line.kind,
    branch: line.branch,
    milestone: line.stream !== null ? line.stream.label : (line.milestone?.title ?? NONE),
    due: line.milestone?.dueOn ?? NONE,
    where: line.where.length === 0 ? 'nowhere yet' : line.where.join(', ')
  }
}

const COLUMNS: Array<{ key: keyof Row; title: string }> = [
  { key: 'order', title: '#' },
  { key: 'kind', title: 'LINE' },
  { key: 'branch', title: 'BRANCH' },
  { key: 'milestone', title: 'MILESTONE' },
  { key: 'due', title: 'DUE' },
  { key: 'where', title: 'WHERE' }
]

function table(lines: Line[]): string[] {
  const rows = lines.map(rowOf)
  const widths = COLUMNS.map(({ key, title }) => Math.max(title.length, ...rows.map((row) => row[key].length)))
  const cells = (values: string[]) => `  ${values.map((value, index) => value.padEnd(widths[index])).join('  ')}`.trimEnd()
  return [chalk.bold(cells(COLUMNS.map((column) => column.title))), ...rows.map((row) => cells(COLUMNS.map((column) => row[column.key])))]
}

function issueBlock(severity: LineIssueSeverity, issues: LineIssue[]): string[] {
  if (issues.length === 0) return []
  const paint = PAINT[severity]
  return ['', chalk.bold(`${HEADINGS[severity]} (${issues.length})`), ...issues.flatMap((entry) => [`  ${paint(entry.code)}  ${entry.message}`, `    ${chalk.gray('→')} ${entry.remediation}`])]
}

/** The report as text, ending with a blank line. */
export function renderLines(report: LinesReport): string {
  const out: string[] = ['', `${chalk.bold('Lines')} (working branch: ${report.workingBranch})`, '', ...table(report.lines)]
  if (report.lines.some((line) => !line.confirmed)) {
    out.push('', chalk.gray('  ? not confirmed: the milestones were not read, so the lines are deduced from the branch names, in version order.'))
  }
  const blocks = (['error', 'warning', 'info'] as const).flatMap((severity) =>
    issueBlock(
      severity,
      report.issues.filter((entry) => entry.severity === severity)
    )
  )
  if (blocks.length === 0) out.push('', chalk.green('No issue.'))
  else out.push(...blocks)
  out.push('')
  return out.join('\n')
}
