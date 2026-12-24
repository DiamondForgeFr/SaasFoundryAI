import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { globToRegExp } from './grade'
import type { BenchTask } from './types'

const execFileAsync = promisify(execFile)

/**
 * The paths a session cannot write (#934).
 *
 * Claude Code protects a short list of folders and files whatever the permission rules say: "`permissions.allow` rules in settings files do not
 * pre-approve protected-path writes", and in `dontAsk` mode, the mode of every run, such a write is "Denied"
 * (https://code.claude.com/docs/en/permission-modes#protected-paths). The documentation says the list it prints is partial, and the calibration of
 * 2026-12-24 measured one more fact the list does not give: `.claude/skills` is inside the protected `.claude` folder. Sixteen runs of four
 * tickets (#562, #838, #839, #920) pointed the model at `.claude/skills/**`, the model asked for an edit, the host answered "denied because Claude
 * Code is running in don't ask mode", and the four candidates failed every one of them with no file changed: the bench had measured the session,
 * not the models.
 *
 * Two proofs follow, both before anything is spent:
 * - FROM THE RULES (this file, free, run with every load of the corpus): no file a task asks the model to change is under a path the documentation
 *   protects. The list is partial, so it can only refuse, never absolve;
 * - FROM THE HOST (`probe.ts`): the probe asks the session to write a file in every folder the fixes change, with the tools of a run, and a refusal
 *   stops the bench. That is the proof for whatever the list does not name.
 */

/** Folders of the documented list, at any depth. */
export const PROTECTED_DIRECTORIES = ['.git', '.config/git', '.vscode', '.idea', '.husky', '.cargo', '.devcontainer', '.yarn', '.mvn', '.claude'] as const

/** `.claude/worktrees/` is the one exception of the documentation that a repository can meet. */
const PROTECTED_EXCEPTIONS = ['.claude/worktrees/']

/** Files of the documented list (the page prints it partially), by name, at any depth. */
export const PROTECTED_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.envrc',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnp.cjs',
  '.bazelrc',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  'lefthook.yaml',
  '.devcontainer.json',
  '.mcp.json',
  '.claude.json'
] as const

const normalise = (path: string): string => path.replace(/^\.\//, '').replace(/\/+$/, '')

/** Why the host refuses a write to this path, or null when no rule of the documentation does. */
export function protectedReason(path: string): string | null {
  const clean = normalise(path)
  const padded = `/${clean}/`
  for (const exception of PROTECTED_EXCEPTIONS) if (padded.includes(`/${exception}`)) return null
  for (const directory of PROTECTED_DIRECTORIES) if (padded.includes(`/${directory}/`)) return `${clean} is inside ${directory}, a folder Claude Code protects: a write there is denied in dontAsk mode`
  const name = clean.split('/').at(-1) ?? clean
  if ((PROTECTED_FILES as readonly string[]).includes(name)) return `${clean} is ${name}, a file Claude Code protects: a write to it is denied in dontAsk mode`
  return null
}

/** The folder a glob of the scope starts from: what comes before the first wildcard. */
export const globBase = (glob: string): string => {
  const wildcard = glob.search(/[*?[]/)
  const literal = wildcard === -1 ? glob : glob.slice(0, wildcard)
  return wildcard === -1 ? literal : literal.replace(/[^/]*$/, '').replace(/\/$/, '')
}

/** What a task's scope asks the host to write that the host refuses, one line each. Free, from the documented list. */
export function scopeProblems(task: Pick<BenchTask, 'inScope'> & { needed?: readonly string[] }): string[] {
  const problems: string[] = []
  for (const glob of task.inScope) {
    const base = globBase(glob)
    // A folder of the scope is probed with a name below it: `docs/**` could hold anything, a protected folder is what the base names.
    const reason = protectedReason(base === glob ? glob : `${base}/x`)
    if (reason) problems.push(`the scope ${JSON.stringify(glob)} asks the model for a write the host refuses: ${reason}`)
  }
  // The files of the task (`needed`) are plain names inside the scope, never a spec and never a path the host always refuses.
  const matchers = task.inScope.map((glob) => globToRegExp(glob))
  for (const path of task.needed ?? []) {
    if (!isPlainRelative(path) || isSpec(path)) problems.push(`needed ${JSON.stringify(path)} is not a file of the repository outside src/__tests__/`)
    else if (!matchers.some((matcher) => matcher.test(path))) problems.push(`needed ${JSON.stringify(path)} is not inside the scope of the task`)
    const reason = protectedReason(path)
    if (reason) problems.push(`needed ${JSON.stringify(path)} is a path the host refuses to write: ${reason}`)
  }
  return problems
}

/** The files a fix changed, read from the repository's history. */
export async function filesChangedByFix(repoRoot: string, task: Pick<BenchTask, 'preFix' | 'fix'>): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['diff', '--name-only', '--no-renames', task.preFix, task.fix], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 })
  return stdout.split('\n').filter(Boolean)
}

const isSpec = (path: string): boolean => path.startsWith('src/__tests__/')

/** A path as the repository names a file: relative, with no `..` and no NUL. A model chooses the paths it asks for; this is what none of its tricks is. */
const isPlainRelative = (path: string): boolean => path !== '' && !path.startsWith('/') && !path.split('/').includes('..') && !path.includes('\0')

/**
 * Whether a refused write is one the task needs: one of the files the real fix changed (`task.needed`, which holds no spec and no mirror), and not a path the host
 * always refuses. It is an exact match with the name of a file, never a glob of the scope: a scope such as `src/commands/**` names `src/commands/.vscode/x.json`
 * too, and a model chooses the paths it asks for, so a refusal of a path it invented, or of a protected one, is never the loss of a file the task needs. The
 * grading writes the mirrors, so a model that asks for a protected copy and is refused has lost nothing as long as it edits the file of the scope.
 */
export const needsPath = (task: Pick<BenchTask, 'needed'>, path: string): boolean => isPlainRelative(path) && (task.needed ?? []).includes(path) && protectedReason(path) === null

/** The files the task needs among these paths, once each, sorted. */
export const neededAmong = (task: Pick<BenchTask, 'needed'>, paths: readonly string[]): string[] => [...new Set(paths.filter((path) => needsPath(task, path)))].sort()

export interface RefusalVerdict {
  /** The files the task needs whose write the host refused. */
  refused: string[]
  /** The files the task needs that the session changed: read from the files of the workspace by the runner, from the write calls of the transcript for an old ledger. */
  edited: string[]
  /**
   * The run measured the session and not the model: the host refused a file the task needs and the model changed none of them. The safe rule for the other
   * case, a model that changed a needed file and was refused another, is that it is graded as any run: the session could write what the task needs, so the run
   * cannot be told from a failed attempt that asks the host for something, and an infrastructure error must never be a way out of a failure. The refusal stays in
   * the notes and the ledger, for the reader.
   */
  lost: boolean
}

export function refusalVerdict(task: Pick<BenchTask, 'needed'>, session: { denied: readonly string[]; changed: readonly string[] }): RefusalVerdict {
  const refused = neededAmong(task, session.denied)
  const edited = neededAmong(task, session.changed)
  return { refused, edited, lost: refused.length > 0 && edited.length === 0 }
}

/**
 * The files the task needs that differ from the pre-fix tree in the workspace once the session ended: read from the files and from the history, never from the
 * write calls of the session, since a shell edit and a path spelled with `..` are writes the calls do not show. A file that differs, that was deleted, or that
 * is not a regular file (a link, a folder) is changed, and so is one that is there when the pre-fix tree cannot show it: the run is then graded, never set aside
 * for a guess.
 */
export async function neededFilesChanged(repoRoot: string, task: Pick<BenchTask, 'needed' | 'preFix'>, workspaceDir: string): Promise<string[]> {
  const changed: string[] = []
  for (const path of task.needed ?? []) {
    const before = await execFileAsync('git', ['show', `${task.preFix}:${path}`], { cwd: repoRoot, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }).then(
      (result) => result.stdout,
      () => null
    )
    const now = await lstat(join(workspaceDir, path)).then(
      async (stats) => (stats.isFile() ? await readFile(join(workspaceDir, path)) : ('other' as const)),
      () => null
    )
    if (now === 'other' || (before === null) !== (now === null) || (before !== null && now !== null && !before.equals(now))) changed.push(path)
  }
  return changed.sort()
}

/**
 * The files of a fix that the model has to write: the ones the fix changed and the scope allows, a spec of the fix apart (the graded ones are copied from
 * the fix, never written by the model) and a mirror of the file it edits (written by the grading). The skill documentation and the manifest that the real
 * fixes also changed are outside the scope, so the task does not ask for them.
 */
export function neededFiles(task: Pick<BenchTask, 'inScope' | 'fixFiles'>, changedByFix: readonly string[]): string[] {
  const matchers = task.inScope.map((glob) => globToRegExp(glob))
  return changedByFix.filter((path) => !isSpec(path) && !task.fixFiles.includes(path) && matchers.some((matcher) => matcher.test(path)))
}

/** The folders those files are in: one write per folder proves the host lets the session write there. */
export const neededDirectories = (files: readonly string[]): string[] => [...new Set(files.map((file) => dirname(file)))].sort()

/**
 * Every folder the fixes of these tasks change inside their scope, and what the documented list already refuses of them. A fix that cannot be read
 * (a shallow clone) is reported, never skipped: the bench would otherwise start without having looked.
 */
export async function neededFoldersOf(repoRoot: string, tasks: readonly BenchTask[]): Promise<{ directories: string[]; problems: string[] }> {
  const directories = new Set<string>()
  const problems: string[] = []
  for (const task of tasks) {
    problems.push(...scopeProblems(task).map((line) => `#${task.ticket}: ${line}`))
    let changed: string[]
    try {
      changed = await filesChangedByFix(repoRoot, task)
    } catch (error) {
      problems.push(`#${task.ticket}: the files its fix changes could not be read (${(error as Error).message.split('\n')[0]}), so their folders were not proven writable`)
      continue
    }
    for (const file of neededFiles(task, changed)) {
      const reason = protectedReason(file)
      if (reason) problems.push(`#${task.ticket}: the fix changes ${reason}`)
      directories.add(dirname(file))
    }
  }
  return { directories: [...directories].sort(), problems }
}
