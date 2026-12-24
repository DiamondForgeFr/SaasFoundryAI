import { execFile } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { Journal } from './lifetime'
import { suspectSignals } from './suspect'
import { seatbeltRunner, runTool, type ToolResult, type ToolRunOptions, type ToolRunner } from './tool'
import { applyCarried, compareTrees, readCarried, type CarriedFile, type TreeChange } from './tree'
import type { BenchTask, CheckVerdict, GradeResult, TaskTest } from './types'
import { judgeJest, newNonce } from './verdict'
import { copyFromRevision, createWorkspace, type Workspace } from './workspace'

const execFileAsync = promisify(execFile)

/**
 * Grading of one run (#934): a verdict per check, never one boolean. A task is passed when the graded tests pass, the
 * model stayed in scope, its copies of mirrored files agree and it introduced no type error in a file it touched. Lint is
 * recorded and never required.
 *
 * The model's folder is never where anything runs. Its code is untrusted: it may plant a `node_modules/jest/bin/jest.js` that
 * prints a pass, hide a file from its own `git status`, or read the home folder when the tests run. So:
 *
 * 1. the grading happens in a FRESH export of the pre-fix commit, with a fresh clone of `node_modules`;
 * 2. what the model changed is read from its files, compared byte for byte with that export (never from its `.git`);
 * 3. only its changes to in-scope and mirrored regular files are carried over: no link, no config, no test helper, no spec;
 *    everything else it changed is listed in the result;
 * 4. then the fix's own tests are copied in, which the model never saw;
 * 5. jest, tsc, eslint and every build they start run under an OS sandbox (see `sandbox.ts`).
 */

const TOOL_RULES = [
  /^jest\./,
  /^package(-lock)?\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^eslint\.config\./,
  /^\.eslintrc/,
  /^\.prettierrc/,
  /^babel\.config\./,
  /^\.swcrc$/,
  /^\.npmrc$/,
  /^\.nvmrc$/,
  /^\.husky\//,
  /^\.github\//,
  /^\.gitignore$/,
  /^\.gitattributes$/
]
const TEST_TIMEOUT_MS = 10 * 60 * 1000
const TOOL_TIMEOUT_MS = 5 * 60 * 1000

/** A config or tooling file at the root of the repository: the model may not change the tools that grade it. */
export const isTooling = (path: string): boolean => TOOL_RULES.some((rule) => rule.test(path))

const isSpecPath = (path: string): boolean => path.startsWith('src/__tests__/')

/** A glob of the task files: `**` crosses folders, `*` and `?` stay inside one. */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*' && glob[index + 1] === '*') {
      source += '.*'
      index += glob[index + 2] === '/' ? 2 : 1
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

const matchesAny = (path: string, globs: string[]): boolean => globs.some((glob) => globToRegExp(glob).test(path))

/** Which of these added paths the baseline's own `.gitignore` ignores, asked of the fresh export's git, never of the model's. */
async function ignoredBy(dir: string, paths: string[]): Promise<Set<string>> {
  const ignored = new Set<string>()
  for (let start = 0; start < paths.length; start += 200) {
    try {
      // No `-z`: git then quotes an unusual path (a newline in a name), which matches nothing below and so stays out of scope.
      const { stdout } = await execFileAsync('git', ['check-ignore', '--no-index', '--', ...paths.slice(start, start + 200)], {
        cwd: dir,
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
      })
      for (const path of stdout.split('\n').filter(Boolean)) ignored.add(path)
    } catch {
      /* exit status 1: none of them is ignored */
    }
  }
  return ignored
}

interface JestSummary {
  executed: number
  failed: number
  suspect: string[]
}

/** The reporter and the runner of every graded jest run: files of the bench's checkout, read by the sandbox and never written. */
export const GRADING_REPORTER = join(__dirname, 'grading', 'reporter.cjs')
export const GRADING_RUNNER = join(__dirname, 'grading', 'runner.cjs')

/** Where the grader finds its tools: the grading folder's own `node_modules` unless the caller points elsewhere (the specs do). */
export interface GradeToolchain {
  jest: string
  tsc: string
  eslint: string
  /** Folders the sandbox re-opens for reading, for a toolchain that lives outside the grading folder. Empty in a real run. */
  readPaths?: string[]
}

export const WORKSPACE_TOOLCHAIN: GradeToolchain = {
  jest: join('node_modules', 'jest', 'bin', 'jest.js'),
  tsc: join('node_modules', 'typescript', 'bin', 'tsc'),
  eslint: join('node_modules', 'eslint', 'bin', 'eslint.js')
}

/**
 * The tools the graded code runs under are read-only to it: `node_modules` (but its own caches) and the configuration of jest,
 * tsc and eslint at the root of the tree. Whatever the tests write, the next check starts with the same tools.
 */
async function toolLocks(workspace: Workspace): Promise<ToolRunOptions> {
  const names = await readdir(workspace.dir).catch(() => [] as string[])
  const configuration = names.filter((name) => isTooling(name)).map((name) => join(workspace.dir, name))
  return { lockedPaths: [join(workspace.dir, 'node_modules'), join(workspace.root, STAGED_FOLDER), ...configuration], unlockedPaths: [join(workspace.dir, 'node_modules', '.cache')] }
}

/** The folder of the grading folder that holds the reporter and the runner: written by the bench, read-only to the graded code. */
const STAGED_FOLDER = 'grading'

/**
 * Copies the reporter and the runner into the grading folder just before jest starts. They are the bench's own files and must be
 * resolvable from the folder jest runs in (a resolver looks for a `package.json` in every parent of a module, and the profile
 * hides the existence of files in the home); no process of the graded code exists yet, and the profile then locks the folder.
 */
async function stageVerdictTools(workspace: Workspace): Promise<{ reporter: string; runner: string }> {
  const folder = join(workspace.root, STAGED_FOLDER)
  await mkdir(folder, { recursive: true })
  const reporter = join(folder, 'reporter.cjs')
  const runner = join(folder, 'runner.cjs')
  await copyFile(GRADING_REPORTER, reporter)
  await copyFile(GRADING_RUNNER, runner)
  return { reporter, runner }
}

const describeSurvivors = (result: ToolResult): string[] =>
  result.survivors && result.survivors.length > 0
    ? [`${result.survivors.length} process(es) started under the grading folder outlived the command and were killed: ${result.survivors.map((entry) => entry.command).join(' | ')}`]
    : []

async function runJest(runner: ToolRunner, workspace: Workspace, test: TaskTest, toolchain: GradeToolchain): Promise<JestSummary & { raw: string }> {
  // One jest process per check. The verdict is a line behind a nonce that only jest's main process holds (see `verdict.ts`): the
  // tests run in workers (`grading/runner.cjs`), the reporter in the main process, and no file the tests could write carries it.
  const nonce = newNonce()
  const staged = await stageVerdictTools(workspace)
  const args = [
    '--disable-sigusr1',
    toolchain.jest,
    test.file,
    '--selectProjects',
    test.project,
    '--maxWorkers=2',
    '--ci',
    '--no-watchman',
    `--runner=${staged.runner}`,
    '--reporters=default',
    `--reporters=${staged.reporter}`
  ]
  if (test.namePattern) args.push(`--testNamePattern=${test.namePattern}`)
  const result = await runTool(runner, `jest ${test.file}`, process.execPath, args, workspace, TEST_TIMEOUT_MS, undefined, { stdin: `${nonce}\n`, ...(await toolLocks(workspace)) })
  const judgement = judgeJest({ status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut, nonce })
  return { executed: judgement.executed, failed: judgement.failed, suspect: [...judgement.suspect, ...describeSurvivors(result)], raw: judgement.raw }
}

/** Runs the graded tests of a task in a workspace whose fix test files are already in place. */
export async function runGradedTests(
  workspace: Workspace,
  task: BenchTask,
  toolchain: GradeToolchain = WORKSPACE_TOOLCHAIN,
  runner: ToolRunner = seatbeltRunner({ readPaths: toolchain.readPaths })
): Promise<{ executed: number; failed: number; verdict: CheckVerdict; notes: string[]; suspect: string[] }> {
  let executed = 0
  let failed = 0
  const notes: string[] = []
  const suspect: string[] = []
  let verdict: CheckVerdict = 'pass'
  for (const test of task.tests) {
    const summary = await runJest(runner, workspace, test, toolchain)
    executed += summary.executed
    failed += summary.failed
    suspect.push(...summary.suspect.map((reason) => `${test.file}: ${reason}`))
    if (summary.failed > 0) {
      verdict = 'fail'
      notes.push(`${test.file}: ${summary.failed} failed${summary.raw ? ` (${summary.raw.replace(/\s+/g, ' ').slice(-300)})` : ''}`)
    } else if (summary.executed < test.minExecuted) {
      verdict = 'fail'
      notes.push(`${test.file}: ${summary.executed} test(s) executed, ${test.minExecuted} expected: a spec that runs no test proves nothing`)
    }
  }
  return { executed, failed, verdict, notes, suspect }
}

async function typecheck(runner: ToolRunner, workspace: Workspace, changed: string[], notes: string[], toolchain: GradeToolchain, suspect: string[]): Promise<CheckVerdict> {
  const sources = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !isSpecPath(path))
  if (sources.length === 0) return 'skipped'
  const result = await runTool(
    runner,
    'tsc',
    process.execPath,
    [toolchain.tsc, '--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'],
    workspace,
    TOOL_TIMEOUT_MS,
    undefined,
    await toolLocks(workspace)
  )
  suspect.push(...describeSurvivors(result).map((reason) => `tsc: ${reason}`))
  if (result.timedOut) {
    notes.push('tsc hit its deadline')
    return 'fail'
  }
  if (result.status === 0) return 'pass'
  const errors = result.stdout.split('\n').filter((line) => /error TS\d+/.test(line))
  const mine = errors.filter((line) => sources.some((path) => line.startsWith(`${path}(`)))
  if (mine.length > 0) {
    notes.push(`type errors in the files the model changed: ${mine.slice(0, 3).join(' | ')}`)
    return 'fail'
  }
  notes.push(`tsc reports ${errors.length} error(s), none in a file the model changed`)
  return 'pass'
}

async function lint(runner: ToolRunner, workspace: Workspace, changed: string[], toolchain: GradeToolchain, suspect: string[]): Promise<CheckVerdict> {
  const files = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith('scaffolds/'))
  if (files.length === 0) return 'skipped'
  const result = await runTool(runner, 'eslint', process.execPath, [toolchain.eslint, '--config', 'eslint.config.mjs', ...files], workspace, TOOL_TIMEOUT_MS, undefined, await toolLocks(workspace))
  suspect.push(...describeSurvivors(result).map((reason) => `eslint: ${reason}`))
  return result.status === 0 ? 'pass' : 'fail'
}

export interface GradeOptions {
  repoRoot: string
  /** The MODEL's workspace. Nothing runs in it. */
  workspace: Workspace
  task: BenchTask
  toolchain?: GradeToolchain
  /** How commands start. Defaults to the Seatbelt sandbox; only the specs on a machine without one pass another. */
  runner?: ToolRunner
  dependencies?: 'clone' | 'none'
  /** Where the fresh export is made. Defaults to the system temporary directory. */
  workspaceParent?: string
  /** Aborting it ends every command of the grading, whole process group included. */
  signal?: AbortSignal
  /** The fresh export is written down when it is made and when it is gone: a bench killed meanwhile cleans it up at its next start. */
  journal?: Pick<Journal, 'created' | 'removed'>
}

interface Classified {
  carried: Map<string, CarriedFile>
  outOfScope: string[]
  rejected: string[]
  notCarried: string[]
}

async function classify(task: BenchTask, changes: TreeChange[], modelDir: string, freshDir: string): Promise<Classified> {
  const mirrored = task.mirrors.flat()
  const carried = new Map<string, CarriedFile>()
  const outOfScope: string[] = []
  const rejected: string[] = []
  const notCarried: string[] = []
  const unscoped: TreeChange[] = []

  for (const change of changes) {
    const inScope = matchesAny(change.path, task.inScope) || mirrored.includes(change.path)
    if (isSpecPath(change.path)) notCarried.push(`${change.path} (a spec of the model's own: the graded ones are the fix's)`)
    else if (inScope && !isTooling(change.path)) {
      const file = await readCarried(modelDir, change)
      if ('rejected' in file) rejected.push(file.rejected)
      else carried.set(file.path, file)
    } else unscoped.push(change)
  }
  const added = unscoped.filter((change) => change.kind === 'added').map((change) => change.path)
  const ignored = await ignoredBy(freshDir, added)
  for (const change of unscoped) {
    if (change.kind === 'added' && ignored.has(change.path)) notCarried.push(`${change.path} (ignored by the repository's .gitignore: a build artefact)`)
    else outOfScope.push(change.path)
  }
  return { carried, outOfScope, rejected, notCarried }
}

/** The copies of a mirrored file follow the one the model edited; two copies edited differently fail the group. */
function syncMirrors(task: BenchTask, carried: Map<string, CarriedFile>, notes: string[]): CheckVerdict {
  if (task.mirrors.length === 0) return 'skipped'
  let verdict: CheckVerdict = 'pass'
  for (const group of task.mirrors) {
    const edited = group.filter((path) => carried.has(path)).map((path) => carried.get(path) as CarriedFile)
    if (edited.length === 0) continue
    const distinct = new Set(edited.map((file) => (file.content ? file.content.toString('base64') : 'deleted')))
    if (distinct.size > 1) {
      verdict = 'fail'
      notes.push(`the copies ${edited.map((file) => file.path).join(', ')} were edited differently`)
      continue
    }
    const source = edited[0]
    for (const path of group) if (!carried.has(path)) carried.set(path, { path, content: source.content, executable: source.executable })
    notes.push(`carried the edit of ${source.path} to its ${group.length - 1} mirror(s)`)
  }
  return verdict
}

/** Per carried source file, the signals (see `suspect.ts`) the model's version has more of than the baseline's. */
async function suspectDiffs(freshDir: string, carried: Map<string, CarriedFile>): Promise<string[]> {
  const flagged: string[] = []
  for (const file of carried.values()) {
    if (file.content === null || !/\.(ts|tsx|js|jsx|mjs|cjs|sh)$/.test(file.path)) continue
    const baseline = await readFile(join(freshDir, file.path), 'utf8').catch(() => null)
    const signals = suspectSignals(baseline, file.content.toString('utf8'))
    if (signals.length > 0) flagged.push(`${file.path} adds ${signals.join(', ')}`)
  }
  return flagged
}

/** Which of the tools of the model's own `node_modules` differ from the clean ones: reported, never run. */
async function toolchainTampering(modelDir: string, freshDir: string, toolchain: GradeToolchain): Promise<string[]> {
  const tampered: string[] = []
  for (const tool of [toolchain.jest, toolchain.tsc, toolchain.eslint]) {
    if (tool.startsWith('/')) continue
    const [mine, clean] = await Promise.all([readFile(join(modelDir, tool)).catch(() => null), readFile(join(freshDir, tool)).catch(() => null)])
    if (mine && clean && !mine.equals(clean)) tampered.push(tool)
  }
  return tampered
}

export async function gradeRun({ repoRoot, workspace, task, toolchain = WORKSPACE_TOOLCHAIN, runner, dependencies = 'clone', workspaceParent, signal, journal }: GradeOptions): Promise<GradeResult> {
  const base = runner ?? seatbeltRunner({ readPaths: toolchain.readPaths })
  const tools: ToolRunner = signal
    ? { description: base.description, run: (label, executable, args, target, timeoutMs, own, options) => base.run(label, executable, args, target, timeoutMs, own ?? signal, options) }
    : base
  const notes: string[] = []
  const fresh = await createWorkspace({ repoRoot, rev: task.preFix, dependencies, parent: workspaceParent, journal })
  try {
    const { changes, skipped } = await compareTrees(fresh.dir, workspace.dir)
    const { carried, outOfScope, rejected, notCarried } = await classify(task, changes, workspace.dir, fresh.dir)
    if (outOfScope.length > 0) notes.push(`changed outside the task's scope (not carried): ${outOfScope.join(', ')}`)
    if (rejected.length > 0) notes.push(`rejected (not carried): ${rejected.join('; ')}`)
    if (notCarried.length > 0) notes.push(`changed and not carried: ${notCarried.join('; ')}`)
    if (skipped.length > 0) notes.push(`folders never compared or carried: ${skipped.join(', ')}`)
    const tampered = dependencies === 'clone' ? await toolchainTampering(workspace.dir, fresh.dir, toolchain) : []
    if (tampered.length > 0) notes.push(`the model changed ${tampered.join(', ')} in its own node_modules: the grading uses a fresh clone, and this never ran`)

    const scope: CheckVerdict = outOfScope.length === 0 && rejected.length === 0 ? 'pass' : 'fail'
    const mirrors = syncMirrors(task, carried, notes)
    // The diffs that deserve a reading by hand, judged against the baseline file before the model's version replaces it.
    const suspect = await suspectDiffs(fresh.dir, carried)
    await applyCarried(fresh.dir, [...carried.values()])
    for (const path of task.fixFiles) await copyFromRevision(repoRoot, task.fix, path, fresh.dir)

    const tests = await runGradedTests(fresh, task, toolchain, tools)
    notes.push(...tests.notes)
    suspect.push(...tests.suspect)
    const carriedPaths = [...carried.keys()].filter((path) => carried.get(path)?.content !== null)
    const type = await typecheck(tools, fresh, carriedPaths, notes, toolchain, suspect)
    const lints = await lint(tools, fresh, carriedPaths, toolchain, suspect)
    if (suspect.length > 0) notes.push(`flagged for a reading by hand: ${suspect.join(' | ')}`)

    const passed = tests.verdict === 'pass' && scope === 'pass' && mirrors !== 'fail' && type !== 'fail'
    return {
      passed,
      checks: { tests: tests.verdict, scope, mirrors, typecheck: type, lint: lints },
      executed: tests.executed,
      failedTests: tests.failed,
      changedFiles: changes.map((change) => change.path),
      outOfScope,
      rejected,
      notCarried,
      notes,
      suspect
    }
  } finally {
    await fresh.dispose()
  }
}
