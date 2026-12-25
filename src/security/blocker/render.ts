import type { ClassifiedAdvisory, ClassifyAnswer } from './contract'

/**
 * The answer of `sf security classify` for a person. Every word that came from the report, the diff or the check is already clean in the answer (`clean`:
 * a character a terminal acts on is `?`), and the rest is written here, so nothing printed can move a cursor, change a colour or hide a line.
 */

const HEADLINES: Readonly<Record<ClassifyAnswer['verdict'], string>> = {
  'not-scan': 'not the declared dependency scan',
  'not-classified': 'the declared dependency scan, not classified',
  own: "the declared dependency scan: the pull request's own defect",
  shared: 'the declared dependency scan: a shared blocker',
  split: "the declared dependency scan: the pull request's own advisories and a shared blocker"
}

function advisoryLine(advisory: ClassifiedAdvisory): string {
  const installed = advisory.version === null ? advisory.package : `${advisory.package}@${advisory.version}`
  const fix = advisory.fixedVersion === null ? 'no fixed version in the report' : `fixed in ${advisory.fixedVersion}`
  const via = advisory.files.length > 0 ? `; changed: ${advisory.files.join(', ')}` : ''
  return `${advisory.id}  ${advisory.severity}  ${installed} (${advisory.ecosystem}, ${advisory.location}; ${fix}; ${advisory.surface}${via})`
}

/** The lines of the answer, in the order a person reads them. */
export function describeAnswer(answer: ClassifyAnswer): string[] {
  const lines = [`Check "${answer.check}" of pull request #${answer.pullRequest}: ${HEADLINES[answer.verdict]}${answer.reason === null ? '' : ` (${answer.reason})`}`]
  lines.push(`  ${answer.message}`)
  if (answer.head !== null) lines.push(`  head ${answer.head.sha.slice(0, 12)}, into ${answer.head.base}`)
  if (answer.report !== null) lines.push(`  report: ${answer.report.status}, ${answer.report.generatedAt}, run ${answer.report.run}, artifact ${answer.report.artifact}`)
  if (answer.own.length > 0) {
    lines.push(`  Own (${answer.own.length}): a dependency file this pull request changes could bring them`)
    for (const advisory of answer.own) lines.push(`    ${advisoryLine(advisory)}`)
  }
  if (answer.shared.length > 0) {
    lines.push(`  Shared (${answer.shared.length}): no dependency file this pull request changes could bring them`)
    for (const advisory of answer.shared) lines.push(`    ${advisoryLine(advisory)}`)
  }
  return lines
}
