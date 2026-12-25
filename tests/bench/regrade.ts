import { isTooling } from './grade'
import type { GradeResult } from './types'

/**
 * The scope rule (#934), read from the grade a ledger recorded, never written back to it.
 *
 * The scope check fails a run that changed a file outside the files its task concerns. That held a careful maintainer's habits against the model: the docs of
 * a command that changes (`docs/cli/*.md`, `docs/fr/cli/*.md`) and a test script (`tests/docker/...`) are updated with the behaviour, and the prompt says only
 * "change only what the ticket needs". A model that does more of the asked job must not fail for it. So, the same for every candidate and every task:
 *
 * - a change to **documentation** (a page or an asset of `docs/`, Markdown outside agent instructions and skills) or to a **test** (a spec, a file of a test
 *   tree) outside the scope is **extra work**: it is reported, it never fails the run, and it was never carried (the grading carries nothing outside the scope,
 *   and the specs that grade a task are the fix's own, copied in after the model's files);
 * - a change to **any other file** outside the scope (source, configuration, an instruction, a skill, a dependency) still fails the run, and so does a link or
 *   a file the grading refused to carry. **When in doubt, it fails.**
 *
 * The rule is applied when a report is made, to the grade of each run, because the ledger is a record of what was seen: the report keeps the verdict of the
 * ledger beside the one it counts, and names each run the rule changed.
 */

export type ExtraKind = 'docs' | 'tests'

/**
 * What is never extra work, Markdown or not, at any depth and whatever the case: the folders of an agent (its instructions, skills, rules, hooks and settings),
 * the folders of the forge and of the commit hooks, the configuration of the documentation site, and `scaffolds/`, whose files (tests and Markdown included) are
 * templates that every generated project ships.
 */
const KEPT_SEGMENTS = new Set(['.agents', '.claude', '.codex', '.kimi', '.cursor', '.gemini', '.github', '.husky', '.saasfoundry', '.vitepress', 'scaffolds'])
/** The files an agent obeys: `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.local.md`, `SKILL.md`, `*.instructions.md`. Matched without case. */
const AGENT_FILES = /^(agents|claude|gemini|qwen|kimi|codex|cursor|windsurf|skill)(\..+)?\.md$|\.instructions\.md$|^copilot-instructions\.md$|^\.cursorrules$/
/** Folders whose Markdown is read by an agent, outside the documentation (a page of `docs/` that speaks of skills is documentation). */
const AGENT_SEGMENTS = new Set(['skills', 'rules', 'instructions', 'agents', 'prompts'])

const isInstruction = (segments: readonly string[], name: string, inDocs: boolean): boolean =>
  // Any folder or file whose name starts with a dot is a tool's own (`.kimi-code`, `.qwen`, `.windsurf`, `.molten`, `.mcp.json`): never extra work.
  segments.some((segment) => segment.startsWith('.')) ||
  segments.slice(0, -1).some((segment) => KEPT_SEGMENTS.has(segment)) ||
  AGENT_FILES.test(name) ||
  (!inDocs && segments.slice(0, -1).some((segment) => AGENT_SEGMENTS.has(segment)))

/** Pages and the usual assets of a documentation folder. */
const DOCS_EXTENSIONS = /\.(md|mdx|png|jpe?g|gif|svg|webp|ico|txt)$/
/** What a test tree holds that is code or data of a test, never configuration (the tooling is excluded before). */
const TEST_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|json|snap|txt|md)$/
const SPEC_NAME = /\.(spec|test)\.[cm]?[jt]sx?$/

/** A spec by its name, or a file of a test tree: `tests/` at the root, or an `__tests__` folder. */
function isTest(segments: readonly string[], name: string): boolean {
  if (SPEC_NAME.test(name)) return true
  return (segments[0] === 'tests' || segments.slice(0, -1).includes('__tests__')) && TEST_EXTENSIONS.test(name)
}

/**
 * What a path outside the scope of a task is: `docs` or `tests` for extra work, `null` for a file that still fails the run. A path that no grading produces (a
 * link out of the folder, an absolute path, a backslash) is never extra work, and neither is anything the rule does not name.
 */
export function extraWorkKind(path: string): ExtraKind | null {
  if (path === '' || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => part === '..' || part === '' || part === '.')) return null
  const lower = path.toLowerCase()
  const segments = lower.split('/')
  const name = segments.at(-1) as string
  const inDocs = segments[0] === 'docs'
  // The tools that grade (jest, tsc, ESLint, the package files) and the instructions an agent obeys: whatever they are called, wherever they are.
  if (isTooling(path) || isTooling(name) || isInstruction(segments, name, inDocs)) return null
  if (inDocs) return DOCS_EXTENSIONS.test(name) ? 'docs' : null
  if (/\.mdx?$/.test(name)) return 'docs'
  if (isTest(segments, name)) return 'tests'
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

/** A check that did not fail for sure: only `pass` and `skipped` count. A check the grade does not hold is not a pass. */
const held = (verdict: string | undefined, accepted: readonly string[]): boolean => verdict !== undefined && accepted.includes(verdict)

/**
 * The verdict the report counts for a graded run, from its recorded grade. A run that failed only on the scope check, for extra work and nothing else, passes
 * when **every other required check passes** (the graded tests, the mirrors, the type check: lint is advisory, as it always was). Nothing else changes: a pass
 * stays a pass, a fail for another reason stays a fail, and the grade is not touched.
 *
 * Ledgers written before the grading recorded a link outside the scope as `rejected` hold it as a bare path of `outOfScope`: such a link, named like a page of
 * documentation, cannot be told from one. The report says so in its Limits.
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
    held(grade.checks.tests, ['pass']) &&
    held(grade.checks.mirrors, ['pass', 'skipped']) &&
    held(grade.checks.typecheck, ['pass', 'skipped'])
  return { original: grade.passed, passed: grade.passed || regraded, regraded, extra: { docs: [...docs].sort(), tests: [...tests].sort() }, blocking }
}
