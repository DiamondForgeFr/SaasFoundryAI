import { execFileSync } from '../../helpers/bounded-child'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AGENT_CONFIGURATION, copyFromRevision, createWorkspace, hasCommit, repositoryRoots } from '../../../../tests/bench/workspace'

// #934 — the workspace of a run is an export of one commit, outside the repository, with no history and no agent configuration.

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

describe('the disposable workspace of a bench run', () => {
  let scratch: string
  let repo: string
  let before: string
  let after: string

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-workspace-')))
    repo = join(scratch, 'repo')
    mkdirSync(join(repo, '.claude', 'rules'), { recursive: true })
    mkdirSync(join(repo, 'src'), { recursive: true })
    git(scratch, 'init', '-q', repo)
    git(repo, 'config', 'user.name', 'fixture')
    git(repo, 'config', 'user.email', 'fixture@localhost')
    git(repo, 'config', 'commit.gpgsign', 'false')
    const write = (path: string, content: string): void => writeFileSync(join(repo, path), content)
    write('src/a.ts', 'export const a = 1\n')
    write('.claude/settings.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo loaded"}]}]}}\n')
    write('.claude/rules/rule.md', '# a rule\n')
    write('.mcp.json', '{"mcpServers":{"x":{"command":"node"}}}\n')
    write('CLAUDE.md', '# instructions\n')
    write('AGENTS.md', '# instructions\n')
    write('.gitignore', 'node_modules\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'before')
    before = git(repo, 'rev-parse', 'HEAD')
    write('src/a.ts', 'export const a = 2\n')
    git(repo, 'commit', '-q', '-am', 'the fix')
    after = git(repo, 'rev-parse', 'HEAD')
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true })
    write('node_modules/dep/index.js', 'module.exports = 1\n')
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  it('holds the tree of the commit asked for, and not the next one', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      expect(readFileSync(join(workspace.dir, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
    } finally {
      await workspace.dispose()
    }
  })

  it('is a repository of its own: one baseline commit, no remote, no fix and no later commit reachable', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      expect(git(workspace.dir, 'rev-list', '--all', '--count')).toBe('1')
      expect(git(workspace.dir, 'rev-parse', 'HEAD')).toBe(workspace.baseline)
      expect(git(workspace.dir, 'remote')).toBe('')
      expect(() => git(workspace.dir, 'cat-file', '-e', `${after}^{commit}`)).toThrow()
      expect(() => git(workspace.dir, 'cat-file', '-e', `${before}^{commit}`)).toThrow()
      expect(existsSync(join(workspace.dir, '.git', 'objects', 'info', 'alternates'))).toBe(false)
      expect(git(workspace.dir, 'status', '--porcelain')).toBe('')
    } finally {
      await workspace.dispose()
    }
  })

  it('sits in the system temporary directory, outside every folder of the repository', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      expect(workspace.dir.startsWith(realpathSync(tmpdir()))).toBe(true)
      for (const root of await repositoryRoots(repo)) expect(workspace.dir.startsWith(`${root}/`)).toBe(false)
      expect(workspace.tmp.startsWith(workspace.root)).toBe(true)
    } finally {
      await workspace.dispose()
    }
  })

  it('refuses a folder inside the repository, and a commit that is not a full id', async () => {
    await expect(createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none', parent: join(repo, 'src') })).rejects.toThrow('inside the repository')
    await expect(createWorkspace({ repoRoot: repo, rev: 'HEAD', dependencies: 'none' })).rejects.toThrow('full commit id')
    await expect(createWorkspace({ repoRoot: repo, rev: before.slice(0, 10), dependencies: 'none' })).rejects.toThrow('full commit id')
  })

  it('carries no file that configures or instructs an agent host', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      for (const path of AGENT_CONFIGURATION) expect(existsSync(join(workspace.dir, path))).toBe(false)
      expect(existsSync(join(workspace.dir, 'src/a.ts'))).toBe(true)
    } finally {
      await workspace.dispose()
    }
  })

  it('turns the git hooks of the tree off, so a commit of the model runs none', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      const hooks = git(workspace.dir, 'config', '--get', 'core.hooksPath')
      expect(hooks.startsWith(workspace.root)).toBe(true)
      expect(existsSync(hooks)).toBe(false)
    } finally {
      await workspace.dispose()
    }
  })

  it('copies node_modules as files, never as a link back to the repository', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'clone' })
    try {
      const modules = join(workspace.dir, 'node_modules')
      expect(lstatSync(modules).isSymbolicLink()).toBe(false)
      expect(readFileSync(join(modules, 'dep', 'index.js'), 'utf8')).toBe('module.exports = 1\n')
      expect(lstatSync(join(modules, 'dep', 'index.js')).isSymbolicLink()).toBe(false)
      // Cloned after the baseline and ignored by git: the grader does not see it as a change of the model.
      expect(git(workspace.dir, 'status', '--porcelain')).toBe('')
    } finally {
      await workspace.dispose()
    }
  })

  it('removes everything it made, and removes only what it made', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    expect(existsSync(workspace.root)).toBe(true)
    await workspace.dispose()
    expect(existsSync(workspace.root)).toBe(false)
    expect(existsSync(join(repo, 'src/a.ts'))).toBe(true)
  })

  it('copies a file of a commit into the workspace, and refuses a path that leaves it', async () => {
    const workspace = await createWorkspace({ repoRoot: repo, rev: before, dependencies: 'none' })
    try {
      await copyFromRevision(repo, after, 'src/a.ts', workspace.dir)
      expect(readFileSync(join(workspace.dir, 'src/a.ts'), 'utf8')).toBe('export const a = 2\n')
      await expect(copyFromRevision(repo, after, '../outside', workspace.dir)).rejects.toThrow('Not a repository path')
      await expect(copyFromRevision(repo, 'HEAD', 'src/a.ts', workspace.dir)).rejects.toThrow('full commit id')
    } finally {
      await workspace.dispose()
    }
  })

  it('tells a commit that is in the checkout from one that is not, as a shallow clone would', async () => {
    expect(await hasCommit(repo, after)).toBe(true)
    expect(await hasCommit(repo, '0'.repeat(40))).toBe(false)
  })
})
