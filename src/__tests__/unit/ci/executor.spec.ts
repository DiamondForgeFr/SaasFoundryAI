import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { detectExecutor, executorLines, findMolten, type MoltenRunner } from '../../../ci/executor'
import { execFileSync } from '../../helpers/bounded-child'
import { sandboxGitEnv } from '../../helpers/pushed-git-sandbox'

// #1425 (FR-CIP-010, AC-2) — whether an executor with an interface is present is something the CLI finds out, never a guess: a `molten` command of the PATH that
// answers `molten version` as MoltenTerm, and whether `molten help` works here (MoltenTerm runs it only in one of its terminals). Nothing in the CI depends on it.

const POSIX = process.platform !== 'win32'
const describeOnPosix = POSIX ? describe : describe.skip

const VERSION = 'MoltenTerm 1.1.0 (built 2026-12-11 12:08), based on Wave Terminal 0.14.5\n'

describeOnPosix('the executor this terminal can see (#1425)', () => {
  let dir: string
  let project: string
  let outside: string

  const put = (folder: string, name = 'molten') => {
    mkdirSync(folder, { recursive: true })
    const file = join(folder, name)
    writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o755)
    return file
  }
  const answers =
    (version: string, help: boolean): MoltenRunner =>
    async (_file, args) => {
      if (args[0] === 'version') return version
      if (help) return 'molten help\n'
      throw new Error('this command must run in a MoltenTerm terminal, and this terminal is not one')
    }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-executor-')))
    project = join(dir, 'project')
    outside = join(dir, 'outside')
    mkdirSync(project)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('says MoltenTerm and its version when its command answers, and that this terminal is one of its own when help works', async () => {
    put(outside)
    const found = await detectExecutor({ root: project, path: outside, run: answers(VERSION, true) })

    expect(found).toEqual({ executorVersion: 1, detected: true, name: 'MoltenTerm', version: '1.1.0', terminal: true, reason: null })
  })

  it('says it is installed but this terminal is not one of its terminals when help refuses', async () => {
    put(outside)
    const found = await detectExecutor({ root: project, path: outside, run: answers(VERSION, false) })

    expect(found).toMatchObject({ detected: true, terminal: false })
  })

  it('says none is detected when no molten command is on the PATH, and runs nothing', async () => {
    const run = jest.fn()
    const found = await detectExecutor({ root: project, path: join(dir, 'nothing-there'), run })

    expect(found).toEqual({ executorVersion: 1, detected: false, name: null, version: null, terminal: false, reason: 'no molten command is on the PATH of this terminal' })
    expect(run).not.toHaveBeenCalled()
  })

  it('says none is detected when the command answers something that is not MoltenTerm, and repeats none of it', async () => {
    put(outside)
    const found = await detectExecutor({ root: project, path: outside, run: answers('other-tool 9.9.9\u001b[31m run me', true) })

    expect(found).toMatchObject({ detected: false, name: null, version: null, terminal: false, reason: 'the molten command on the PATH did not answer as MoltenTerm' })
    expect(JSON.stringify(found)).not.toContain('other-tool')
  })

  it('says none is detected when the command fails or does not answer in time', async () => {
    put(outside)
    const found = await detectExecutor({
      root: project,
      path: outside,
      run: async () => {
        throw new Error('ETIMEDOUT')
      }
    })

    expect(found).toMatchObject({ detected: false, reason: 'the molten command on the PATH did not answer as MoltenTerm' })
  })

  // a project (a dependency of it, a script in it) must never be able to have the CLI run a command of its own as "molten"
  it('never runs a molten that is in the checkout, in a node_modules, behind a relative PATH entry or behind a link into the checkout', async () => {
    put(project)
    put(join(project, 'bin'))
    put(join(dir, 'other', 'node_modules', '.bin'))
    mkdirSync(join(dir, 'linked'))
    symlinkSync(join(project, 'bin', 'molten'), join(dir, 'linked', 'molten'))
    const path = [project, join(project, 'bin'), join(dir, 'other', 'node_modules', '.bin'), join(dir, 'linked'), '.', 'bin', ''].join(delimiter)

    expect(await findMolten(path, project)).toBeNull()
    const run = jest.fn()
    expect((await detectExecutor({ root: project, path, run })).detected).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('takes the first molten of the PATH that is outside the checkout, and a folder or a file that cannot be run is none', async () => {
    mkdirSync(join(dir, 'a-folder', 'molten'), { recursive: true })
    mkdirSync(join(dir, 'not-executable'))
    writeFileSync(join(dir, 'not-executable', 'molten'), '')
    const real = put(outside)
    const path = [join(dir, 'a-folder'), join(dir, 'not-executable'), outside].join(delimiter)

    expect(await findMolten(path, project)).toBe(real)
  })

  // a session that builds in a linked worktree, or in a repository cloned inside another one, must not run a molten that the project wrote beside it
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: sandboxGitEnv(), stdio: 'pipe' })
  const repository = (folder: string) => {
    mkdirSync(folder, { recursive: true })
    git(folder, 'init', '--quiet')
    git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'initial')
    return folder
  }

  it('never runs a molten of another worktree of the repository, the primary checkout included', async () => {
    repository(project)
    const first = join(dir, 'worktrees', 'one')
    const second = join(dir, 'worktrees', 'two')
    git(project, 'worktree', 'add', '--quiet', '-b', 'one', first)
    git(project, 'worktree', 'add', '--quiet', '-b', 'two', second)
    for (const folder of [join(project, 'bin'), join(second, 'bin'), join(first, 'bin')]) put(folder)
    const path = [join(project, 'bin'), join(second, 'bin'), join(first, 'bin')].join(delimiter)

    // asked from a linked worktree, and from the primary checkout
    expect(await findMolten(path, first)).toBeNull()
    expect(await findMolten(path, project)).toBeNull()
    const real = put(outside)
    expect(await findMolten([path, outside].join(delimiter), first)).toBe(real)
  })

  it('never runs a molten of a repository that holds this one', async () => {
    const outer = repository(join(dir, 'outer'))
    const inner = repository(join(outer, 'projects', 'inner'))
    put(join(outer, 'tools'))
    put(join(inner, 'bin'))

    expect(await findMolten([join(outer, 'tools'), join(inner, 'bin')].join(delimiter), inner)).toBeNull()
  })

  // a home folder kept in Git (dotfiles) is not a project: it would hide every molten installed under it
  it('does not take a repository at the home folder, or above it, for one that holds the project', async () => {
    const home = repository(join(dir, 'home'))
    const inside = repository(join(home, 'code', 'app'))
    const real = put(join(home, '.local', 'bin'))

    expect(await findMolten(join(home, '.local', 'bin'), inside, process.platform, home)).toBe(real)
    expect((await detectExecutor({ root: inside, path: join(home, '.local', 'bin'), home, run: answers(VERSION, true) })).detected).toBe(true)
  })

  it('prints what was found, and that nothing depends on it', async () => {
    put(outside)
    const inside = executorLines(await detectExecutor({ root: project, path: outside, run: answers(VERSION, true) }))
    const outsideTerminal = executorLines(await detectExecutor({ root: project, path: outside, run: answers(VERSION, false) }))
    const none = executorLines(await detectExecutor({ root: project, path: join(dir, 'nothing-there'), run: jest.fn() }))

    expect(inside[0]).toBe('Executor: MoltenTerm 1.1.0, and this terminal is one of its terminals.')
    expect(outsideTerminal[0]).toBe('Executor: MoltenTerm 1.1.0 is installed, and this terminal is not one of its terminals.')
    expect(none[0]).toBe('Executor: none detected, no molten command is on the PATH of this terminal.')
    for (const lines of [inside, outsideTerminal, none]) expect(lines).toContain('Nothing in the CI depends on it: the manifest, the placement and every sf ci command are the same without it.')
  })
})
