import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { Journal } from './lifetime'

const execFileAsync = promisify(execFile)

/**
 * The disposable workspace of one run (#934): the tree of a commit exported WITHOUT its history, in a folder of the
 * system temporary directory, as a repository of its own with one commit.
 *
 * Why an export and not `git worktree add`: a linked worktree shares the object store of the repository, so the fix
 * commit (and every later commit) stays one `git log --all` or `git show <sha>` away from the model. `git archive` reads
 * the commit once and the workspace holds only the files. Its own `git init` gives the grader a baseline to diff against
 * and gives the model a plain repository with a single commit, no remote and no alternates.
 */

const FULL_SHA = /^[0-9a-f]{40}$/

/** Files that configure or instruct an agent host. The workspace has none, so no tree-level customisation can load. */
export const AGENT_CONFIGURATION = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/CLAUDE.md',
  '.claude/rules',
  '.claude/agents',
  '.claude/commands',
  '.mcp.json',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'GEMINI.md'
]

export interface WorkspaceOptions {
  repoRoot: string
  /** A full commit id. */
  rev: string
  /** `clone` copies `node_modules` of the repository into the workspace (copy-on-write where the file system has it). */
  dependencies: 'clone' | 'none'
  /** Where the temporary folder is made. Defaults to the system temporary directory; never inside the repository. */
  parent?: string
  stripAgentConfiguration?: boolean
  /** The folder is written down as soon as it exists and again once it is gone, so that a bench killed in between can clean up at the next start. */
  journal?: Pick<Journal, 'created' | 'removed'>
}

export interface Workspace {
  /** The temporary folder holding everything of the run. */
  root: string
  /** The model's working directory. */
  dir: string
  /** A private TMPDIR for the run. */
  tmp: string
  /** The commit of the exported tree, in the workspace's own repository. */
  baseline: string
  dispose(): Promise<void>
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout
}

const inside = (child: string, parent: string): boolean => {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}

/** The folders that hold the repository's own history: the checkout, its `.git`, and the checkout every worktree hangs from. */
export async function repositoryRoots(repoRoot: string): Promise<string[]> {
  const top = (await git(repoRoot, ['rev-parse', '--show-toplevel'])).trim()
  const common = resolve(top, (await git(repoRoot, ['rev-parse', '--git-common-dir'])).trim())
  return [...new Set([await realpath(top), await realpath(common), await realpath(dirname(common))])]
}

export async function createWorkspace(options: WorkspaceOptions): Promise<Workspace> {
  if (!FULL_SHA.test(options.rev)) throw new Error(`A workspace is exported from a full commit id, not ${JSON.stringify(options.rev)}.`)
  const roots = await repositoryRoots(options.repoRoot)
  const parent = await realpath(options.parent ?? tmpdir())
  if (roots.some((root) => inside(parent, root))) throw new Error(`The workspace folder ${parent} is inside the repository: a run never works inside the repository.`)

  const root = await mkdtemp(join(parent, 'sf-bench-'))
  const dir = join(root, 'work')
  const tmp = join(root, 'tmp')
  const dispose = async (): Promise<void> => {
    if (!root.startsWith(join(parent, 'sf-bench-'))) throw new Error(`Refusing to remove ${root}.`)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    await options.journal?.removed({ kind: 'workspace', path: root })
  }
  try {
    // The folder exists: it is written down before anything is put in it. (A bench killed between `mkdtemp` and this line leaves an empty folder.)
    await options.journal?.created({ kind: 'workspace', path: root })
    await mkdir(dir)
    await mkdir(tmp)
    const archive = join(root, 'tree.tar')
    await git(options.repoRoot, ['archive', '--format=tar', '-o', archive, options.rev])
    await execFileAsync('tar', ['-xf', archive, '-C', dir], { maxBuffer: 64 * 1024 * 1024 })
    await rm(archive, { force: true })
    if (options.stripAgentConfiguration !== false) {
      for (const path of AGENT_CONFIGURATION) await rm(join(dir, path), { recursive: true, force: true })
    }
    await git(dir, ['init', '-q'])
    await git(dir, ['config', 'user.name', 'bench'])
    await git(dir, ['config', 'user.email', 'bench@localhost'])
    await git(dir, ['config', 'commit.gpgsign', 'false'])
    await git(dir, ['config', 'core.hooksPath', join(root, 'no-hooks')])
    await git(dir, ['add', '-A'])
    await git(dir, ['commit', '-q', '--no-verify', '-m', 'baseline'])
    const baseline = (await git(dir, ['rev-parse', 'HEAD'])).trim()
    if (options.dependencies === 'clone') await cloneDependencies(options.repoRoot, dir)
    return { root, dir, tmp, baseline, dispose }
  } catch (error) {
    await dispose().catch(() => undefined)
    throw error
  }
}

/** Copy `node_modules` into the workspace. A symlink would point the model back at the repository and the sandbox would not read through it. */
async function cloneDependencies(repoRoot: string, dir: string): Promise<void> {
  const source = join(repoRoot, 'node_modules')
  const flags = process.platform === 'darwin' ? ['-cR'] : process.platform === 'linux' ? ['-R', '--reflink=auto'] : ['-R']
  await execFileAsync('cp', [...flags, source, join(dir, 'node_modules')], { maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 })
}

/** Writes a file of the repository at `rev` into the workspace, whole, creating its folders. */
export async function copyFromRevision(repoRoot: string, rev: string, path: string, dir: string): Promise<void> {
  if (!FULL_SHA.test(rev)) throw new Error('A file is read from a full commit id.')
  if (path.startsWith('/') || path.split('/').includes('..')) throw new Error(`Not a repository path: ${path}`)
  const { stdout } = await execFileAsync('git', ['show', `${rev}:${path}`], { cwd: repoRoot, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  const target = join(dir, path)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, stdout)
}

/** Whether a commit is in the object store of the checkout: a shallow clone does not carry the corpus history. */
export async function hasCommit(repoRoot: string, rev: string): Promise<boolean> {
  try {
    await git(repoRoot, ['cat-file', '-e', `${rev}^{commit}`])
    return true
  } catch {
    return false
  }
}
