import { isTooling } from './grade'
import type { GradeResult } from './types'

/**
 * The scope rule (#934), read from the grade a ledger recorded, never written back to it.
 *
 * The scope check fails a run that changed a file outside the files its task concerns. That held a careful maintainer's habits against the model: the docs of
 * a command that changes (`docs/cli/*.md`, `docs/fr/cli/*.md`) and a test script (`tests/docker/...`) are updated with the behaviour, and the prompt says only
 * "change only what the ticket needs". A model that does more of the asked job must not fail for it. So, the same for every candidate and every task:
 *
 * - a change to **documentation** (`docs/**`, Markdown outside agent instructions and skills) or to a **test** (a spec, `tests/**`) outside the scope is
 *   **extra work**: it is reported, it never fails the run, and it was never carried (the grading carries nothing outside the scope, and the specs that grade a task
 *   are the fix's own, copied in after the model's files);
 * - a change to **any other file** outside the scope (source, configuration, an instruction, a skill, a dependency) still fails the run, and so does a link or a
 *   file the grading refused to carry.
 *
 * The rule is applied when a report is made, to the grade of each run, because the ledger is a record of what was seen: the report keeps the verdict of the
 * ledger beside the one it counts, and names each run the rule changed.
 */

export type ExtraKind = 'docs' | 'tests'

/**
 * What is never extra work, Markdown or not. The files an agent obeys (its instructions, its skills, its rules, its hooks and settings): a change to one of them
 * changes what an agent does, not what a reader reads. And `scaffolds/`, whose files, tests and Markdown included, are templates that every generated project
 * ships: a change to one is a change of the product, whatever its extension.
 */
const KEPT_FOLDERS = ['.agents/', '.claude/', '.codex/', '.kimi/', '.cursor/', '.gemini/', '.github/', '.husky/', '.saasfoundry/', 'scaffolds/']
const AGENT_FILES = /^(AGENTS|CLAUDE|GEMINI|SKILL|copilot-instructions)\.md$|\.instructions\.md$|^\.cursorrules$/
const AGENT_SEGMENTS = /(^|\/)(skills|rules|instructions|agents|prompts)\//

/** A page of `docs/` that is about skills or agents is documentation, so the folder names only count outside it; the files an agent reads count everywhere. */
const isInstruction = (path: string): boolean =>
  KEPT_FOLDERS.some((folder) => path.startsWith(folder)) || AGENT_FILES.test(path.split('/').at(-1) as string) || (!path.startsWith('docs/') && AGENT_SEGMENTS.test(path))

const isMarkdown = (path: string): boolean => /\.mdx?$/i.test(path)

/** The documentation of the repository: its `docs/` folder (never the configuration of the site) and its Markdown. */
function isDocumentation(path: string, name: string): boolean {
  if (path.startsWith('docs/')) return !path.startsWith('docs/.vitepress/')
  return isMarkdown(name)
}

const isTest = (path: string): boolean => /(^|\/)(__tests__|tests)\//.test(path) || /\.(spec|test)\.[cm]?[jt]sx?$/.test(path)

/**
 * What a path outside the scope of a task is: `docs` or `tests` for extra work, `null` for a file that still fails the run. A path that no grading produces (a
 * link out of the folder, an absolute path, a backslash) is never extra work.
 */
export function extraWorkKind(path: string): ExtraKind | null {
  if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) return null
  const name = path.split('/').at(-1) as string
  // The tools that grade (jest, tsc, ESLint, the package files) and the instructions an agent obeys: whatever they are called, wherever they are.
  if (isTooling(path) || isTooling(name) || isInstruction(path)) return null
  if (isDocumentation(path, name)) return 'docs'
  if (isTest(path)) return 'tests'
  return null
}

export interface Verdict {
  /** What the grading wrote in the ledger. */
  original: boolean
  /** What the report counts. */
  passed: boolean
  /** True when the rule turned a failed run into a pass. */
  regraded: boolean
  /** The docs the model updated and the tests it wrote or changed outside the scope: extra work, sorted, never carried. */
  extra: { docs: string[]; tests: string[] }
  /** The changes outside the scope that still fail the run. */
  blocking: string[]
}

/** A spec of the model's own, as the grading lists it among what it did not carry. */
const OWN_SPEC = /^(.+?) \(a spec of the model's own/

/**
 * The verdict the report counts for a graded run, from its recorded grade. A run that failed only on the scope check, for extra work and nothing else, passes
 * when **every other required check passes** (the graded tests, the mirrors, the type check: lint is advisory, as it always was). Nothing else changes: a pass
 * stays a pass, a fail for another reason stays a fail, and the grade is not touched.
 */
export function verdictOf(grade: GradeResult | null | undefined): Verdict | null {
  if (!grade) return null
  const docs = new Set<string>()
  const tests = new Set<string>()
  const blocking: string[] = []
  for (const path of grade.outOfScope) {
    const kind = extraWorkKind(path)
    if (kind === 'docs') docs.add(path)
    else if (kind === 'tests') tests.add(path)
    else blocking.push(path)
  }
  for (const entry of grade.notCarried) {
    const spec = OWN_SPEC.exec(entry)
    if (spec) tests.add(spec[1])
  }
  const regraded =
    !grade.passed &&
    grade.checks.scope === 'fail' &&
    grade.outOfScope.length > 0 &&
    blocking.length === 0 &&
    grade.rejected.length === 0 &&
    grade.checks.tests === 'pass' &&
    grade.checks.mirrors !== 'fail' &&
    grade.checks.typecheck !== 'fail'
  return { original: grade.passed, passed: grade.passed || regraded, regraded, extra: { docs: [...docs].sort(), tests: [...tests].sort() }, blocking }
}
