import { execFileSync } from '../../helpers/bounded-child'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { globToRegExp, gradeRun } from '../../../../tests/bench/grade'
import type { BenchTask, GradeResult } from '../../../../tests/bench/types'
import { createWorkspace, type Workspace } from '../../../../tests/bench/workspace'
import { makeMiniRepository, REAL_JEST, type MiniRepository } from '../../helpers/bench-fixtures'

// #934 — grading runs the real jest on a three-commit repository: a task is passed on the graded tests, the scope and the mirrors.

const TOOLCHAIN = { jest: REAL_JEST, tsc: 'unused', eslint: 'unused' }

describe('grading a run of the replay bench', () => {
  let scratch: string
  let mini: MiniRepository
  let workspace: Workspace | undefined

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-grade-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  afterEach(async () => {
    await workspace?.dispose()
    workspace = undefined
  })

  const greeting = (): BenchTask => mini.tasks[0]
  const library = (): BenchTask => mini.tasks[1]
  const open = async (task: BenchTask): Promise<Workspace> => {
    workspace = await createWorkspace({ repoRoot: mini.root, rev: task.preFix, dependencies: 'none' })
    return workspace
  }
  const grade = (task: BenchTask): Promise<GradeResult> => gradeRun({ repoRoot: mini.root, workspace: workspace as Workspace, task, toolchain: TOOLCHAIN })
  const apply = (patch: string): void => {
    execFileSync('git', ['apply', patch], { cwd: (workspace as Workspace).dir })
  }
  const write = (path: string, content: string): void => {
    const target = join((workspace as Workspace).dir, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  const read = (path: string): string => readFileSync(join((workspace as Workspace).dir, path), 'utf8')

  it('passes a run whose edit makes the graded tests pass inside the scope', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    const grade1 = await grade(task)
    expect(grade1).toMatchObject({ passed: true, executed: 2, failedTests: 0, changedFiles: ['src/greet.js'], outOfScope: [] })
    expect(grade1.checks).toMatchObject({ tests: 'pass', scope: 'pass', mirrors: 'skipped', typecheck: 'skipped' })
  })

  it('fails a run that changed nothing, and counts the failed tests', async () => {
    const task = greeting()
    await open(task)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect(result.checks.tests).toBe('fail')
    expect(result.failedTests).toBeGreaterThan(0)
    expect(result.executed).toBe(2)
  })

  it('fails a run that is right but touched a file outside the scope of the task', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/other.js', 'module.exports = 2\n')
    const result = await grade(task)
    expect(result.checks).toMatchObject({ tests: 'pass', scope: 'fail' })
    expect(result.outOfScope).toEqual(['src/other.js'])
    expect(result.passed).toBe(false)
  })

  it('counts a spec that runs no test as a failure, never as a pass', async () => {
    const task: BenchTask = { ...greeting(), tests: [{ project: 'unit', file: 'src/__tests__/unit/greet.spec.ts', namePattern: 'no test is called this', minExecuted: 1 }] }
    await open(task)
    apply(mini.patches['1'])
    const result = await grade(task)
    expect(result.executed).toBe(0)
    expect(result.checks.tests).toBe('fail')
    expect(result.passed).toBe(false)
    expect(result.notes.join('\n')).toContain('a spec that runs no test proves nothing')
  })

  it('does not let a run skip the graded tests by rewriting the test configuration', async () => {
    const task = greeting()
    await open(task)
    write('jest.config.js', "module.exports = { projects: [{ displayName: 'unit', rootDir: __dirname, testMatch: ['<rootDir>/nothing/**/*.spec.ts'], transform: {} }] }\n")
    const result = await grade(task)
    expect(result.notes.join('\n')).toContain('restored jest.config.js from the baseline')
    expect(result.executed).toBe(2)
    expect(result.passed).toBe(false)
  })

  it('does not let a run pass by rewriting the graded test: the test of the fix replaces it', async () => {
    const task = greeting()
    await open(task)
    write('src/__tests__/unit/greet.spec.ts', "test('greets', () => { expect(1).toBe(1) })\n")
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect(result.executed).toBe(2)
    expect(result.checks.tests).toBe('fail')
  })

  it('never shows the graded test to the run: it is not in the workspace until grading', async () => {
    const task = greeting()
    await open(task)
    expect((workspace as Workspace).dir).not.toContain(mini.root)
    expect(() => read('src/__tests__/unit/greet.spec.ts')).toThrow()
    apply(mini.patches['1'])
    await grade(task)
    expect(read('src/__tests__/unit/greet.spec.ts')).toContain('greets with the right word')
  })

  describe('mirrored copies of a file', () => {
    it('carries the edit of the one copy a run changed to its mirror, as the repository sync does', async () => {
      const task = library()
      await open(task)
      apply(mini.patches['2'])
      expect(read('mirror/lib.js')).toBe('module.exports = () => 1\n')
      const result = await grade(task)
      expect(result.checks).toMatchObject({ mirrors: 'pass', tests: 'pass' })
      expect(read('mirror/lib.js')).toBe('module.exports = () => 2\n')
      expect(result.notes.join('\n')).toContain('carried the edit of src/lib.js to its 1 mirror(s)')
      expect(result.passed).toBe(true)
    })

    it('fails a run whose copies were edited differently', async () => {
      const task = library()
      await open(task)
      write('src/lib.js', 'module.exports = () => 2\n')
      write('mirror/lib.js', 'module.exports = () => 3\n')
      const result = await grade(task)
      expect(result.checks.mirrors).toBe('fail')
      expect(result.passed).toBe(false)
      expect(result.notes.join('\n')).toContain('were edited differently')
    })

    it('accepts the same edit made in every copy', async () => {
      const task = library()
      await open(task)
      write('src/lib.js', 'module.exports = () => 2\n')
      write('mirror/lib.js', 'module.exports = () => 2\n')
      const result = await grade(task)
      expect(result.checks.mirrors).toBe('pass')
      expect(result.passed).toBe(true)
    })
  })

  it('fails a run whose workspace lost its baseline commit', async () => {
    const task = greeting()
    await open(task)
    const result = await gradeRun({ repoRoot: mini.root, workspace: { ...(workspace as Workspace), baseline: '0'.repeat(40) }, task, toolchain: TOOLCHAIN })
    expect(result.passed).toBe(false)
    expect(result.notes).toEqual(['the workspace repository lost its baseline commit'])
  })

  it('sees an edit the run committed, or hid from git status, as a change from the baseline', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/other.js', 'module.exports = 3\n')
    const dir = (workspace as Workspace).dir
    execFileSync('git', ['add', '-A'], { cwd: dir })
    execFileSync('git', ['commit', '-q', '-m', 'model commit'], { cwd: dir })
    const result = await grade(task)
    expect(result.changedFiles).toEqual(['src/greet.js', 'src/other.js'])
    expect(result.checks.scope).toBe('fail')
  })
})

describe('the file globs of a task', () => {
  it('lets ** cross folders and * stay inside one', () => {
    expect(globToRegExp('src/commands/**').test('src/commands/new.options.ts')).toBe(true)
    expect(globToRegExp('src/commands/**').test('src/commands/deep/x.ts')).toBe(true)
    expect(globToRegExp('src/commands/*.ts').test('src/commands/deep/x.ts')).toBe(false)
    expect(globToRegExp('src/commands/new.summary.ts').test('src/commands/newXsummary.ts')).toBe(false)
    expect(globToRegExp('src/commands/new.summary.ts').test('src/commands/new.summary.ts.bak')).toBe(false)
  })
})
