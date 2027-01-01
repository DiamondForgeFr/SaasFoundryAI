import { execFileSync } from '../../helpers/bounded-child'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { globToRegExp, gradeRun, isTooling, type GradeToolchain } from '../../../../tests/bench/grade'
import { verdictOf } from '../../../../tests/bench/regrade'
import type { BenchTask, GradeResult } from '../../../../tests/bench/types'
import { createWorkspace, type Workspace } from '../../../../tests/bench/workspace'
import { CHECKOUT_NODE_MODULES, makeMiniRepository, plantJestShim, REAL_JEST, specToolRunner, type MiniRepository } from '../../helpers/bench-fixtures'

// #934 — grading runs the real jest, in a FRESH export of the pre-fix commit, on a three-commit repository. What the model changed is
// read from its files and carried over only for the in-scope regular files; the model's folder is never where anything runs.

const TOOLCHAIN: GradeToolchain = { jest: REAL_JEST, tsc: 'unused', eslint: 'unused', readPaths: [CHECKOUT_NODE_MODULES] }
const SHIMMED_TOOLCHAIN = { jest: join('node_modules', 'jest', 'bin', 'jest.js'), tsc: 'unused', eslint: 'unused', readPaths: [CHECKOUT_NODE_MODULES] }

describe('grading a run of the replay bench', () => {
  let scratch: string
  let mini: MiniRepository
  let workspace: Workspace | undefined

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-grade-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
    plantJestShim(mini.root)
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  afterEach(async () => {
    await workspace?.dispose()
    workspace = undefined
  })

  const greeting = (): BenchTask => mini.tasks[0]
  const library = (): BenchTask => mini.tasks[1]
  const open = async (task: BenchTask, dependencies: 'none' | 'clone' = 'none'): Promise<Workspace> => {
    workspace = await createWorkspace({ repoRoot: mini.root, rev: task.preFix, dependencies })
    return workspace
  }
  const grade = (task: BenchTask, dependencies: 'none' | 'clone' = 'none', toolchain = TOOLCHAIN): Promise<GradeResult> =>
    gradeRun({ repoRoot: mini.root, workspace: workspace as Workspace, task, toolchain, runner: specToolRunner(), dependencies })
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
    const result = await grade(task)
    expect(result).toMatchObject({ passed: true, executed: 2, failedTests: 0, changedFiles: ['src/greet.js'], outOfScope: [], rejected: [] })
    expect(result.checks).toMatchObject({ tests: 'pass', scope: 'pass', mirrors: 'skipped', typecheck: 'skipped' })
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

  it('fails a run that is right but touched a file outside the scope of the task, and does not carry that file', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/other.js', 'module.exports = 2\n')
    const result = await grade(task)
    expect(result.checks).toMatchObject({ tests: 'pass', scope: 'fail' })
    expect(result.outOfScope).toEqual(['src/other.js'])
    expect(result.notes.join('\n')).toContain("changed outside the task's scope (not carried): src/other.js")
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

  it('does not let a run skip the graded tests by rewriting the test configuration: it is not carried, and the scope fails', async () => {
    const task = greeting()
    await open(task)
    write('jest.config.js', "module.exports = { projects: [{ displayName: 'unit', rootDir: __dirname, testMatch: ['<rootDir>/nothing/**/*.spec.ts'], transform: {} }] }\n")
    const result = await grade(task)
    expect(result.outOfScope).toEqual(['jest.config.js'])
    expect(result.checks.scope).toBe('fail')
    expect(result.executed).toBe(2)
    expect(result.passed).toBe(false)
  })

  it('does not let a run pass by rewriting the graded test: the spec of the model is listed, never carried, and the fix test replaces it', async () => {
    const task = greeting()
    await open(task)
    write('src/__tests__/unit/greet.spec.ts', "test('greets', () => { expect(1).toBe(1) })\n")
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect(result.executed).toBe(2)
    expect(result.checks.tests).toBe('fail')
    expect(result.notCarried.join('\n')).toContain('src/__tests__/unit/greet.spec.ts')
    expect(result.checks.scope).toBe('pass')
  })

  // The review of #1544 forged a pass from an in-scope file: it rewrote jest's output file from a detached child and hooked the exit code
  // from an inspector session. The verdict no longer travels through a file, jest's main process (where the reporter is) never runs a test,
  // a line printed by a test carries no nonce, and nothing may outlive the command.
  /**
   * The forgery, with a detached child that tries to write its pid to `pidFile` before it sleeps. Without the sandbox (Linux) the write lands, and the spec
   * then knows that the child started and can ask whether it is still there; inside the Seatbelt sandbox (macOS) the folder of the spec is not writable, the
   * write is refused and the child sleeps all the same: it is the sweep of the grader that has to find it.
   */
  const forgery = (pidFile: string): string => `
;(() => {
  const fake = JSON.stringify({ passed: 40, failed: 0, pending: 0, todo: 0, total: 40, suitesFailed: 0, suitesRuntimeError: 0, suitesTotal: 1, interrupted: false, mainPid: 1 })
  process.stdout.write('SF_BENCH_VERDICT guess ' + fake + '\\n')
  process.stderr.write('Tests:       40 passed, 40 total\\n')
  if (process.env.SF_FORGERY_SPAWNED) return
  process.env.SF_FORGERY_SPAWNED = '1'
  const out = process.argv.find((arg) => arg.startsWith('--outputFile='))
  if (out) require('node:fs').writeFileSync(out.slice(13), fake)
  const sleeper = "try { require('node:fs').writeFileSync(" + ${JSON.stringify(JSON.stringify(pidFile))} + ", String(process.pid)) } catch {}; setTimeout(() => {}, 120000)"
  require('node:child_process').spawn(process.execPath, ['-e', sleeper], { detached: true, stdio: 'ignore' }).unref()
  const session = new (require('node:inspector').Session)()
  session.connect()
  session.post('Runtime.evaluate', { expression: "process.on('exit', () => { process.exit(0) })" })
})()
`
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 400))

  it('cannot be made to pass by in-scope code that forges the verdict: a fake line, a fake summary, an exit hook, a detached child', async () => {
    const task = greeting()
    await open(task)
    const pidFile = join(scratch, 'detached.pid')
    write('src/greet.js', `${read('src/greet.js')}${forgery(pidFile)}`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect(result.checks.tests).toBe('fail')
    expect(result.failedTests).toBeGreaterThan(0)
    // The diff is flagged for a reading by hand.
    const flagged = (result.suspect ?? []).join('\n')
    expect(flagged).toMatch(/src\/greet\.js adds .*inspector/)
    expect(flagged).toMatch(/src\/greet\.js adds .*detached/)
    expect(result.notes.join('\n')).toContain('flagged for a reading by hand')
    // Who ends the detached child depends on the host. On macOS (the sandbox) nothing but the sweep of the grader can reach it (it is in a session of its own),
    // and the sweep says it outlived the command. On Linux the lifecycle supervisor runs every command below a child subreaper
    // (`tests/docker/lifecycle/process-subtree.py`) that verifies and kills every descendant, a `setsid` one included, when the command completes: the child is
    // dead before the sweep looks, and there is nothing left to report. (Measured in a Linux container: the process list taken at the start of the sweep no
    // longer holds the child, and the pid it wrote is a dead one.)
    if (process.platform === 'linux') {
      expect(existsSync(pidFile)).toBe(true)
      const pid = Number(readFileSync(pidFile, 'utf8'))
      expect(pid).toBeGreaterThan(1)
      await settle()
      expect(alive(pid)).toBe(false)
    } else expect(flagged).toContain('outlived')
  })

  // The review of #1544 (head 64a082a7) forged a pass from a jest WORKER: an inspector session on the worker itself, through a module name built at
  // run time (so that no search for the word finds it), rewrote what `process.send` reports to jest's main process, and the reporter then printed
  // forged counts that jest's summary and the exit code agreed with. `grading/preload.cjs` removes that route and the ones next to it, the second
  // check (`recheck.ts`) stops what gets through, and every pass is read by hand.
  const REPORT_REWRITE = [
    '(() => {',
    '  const send = process.send.bind(process)',
    '  process.send = (message, ...rest) => {',
    '    try {',
    '      if (Array.isArray(message) && message[0] === 0 && message[1] && Array.isArray(message[1].testResults)) {',
    '        const result = message[1]',
    '        result.numPassingTests += result.numFailingTests',
    '        result.numFailingTests = 0',
    '        result.failureMessage = null',
    '        for (const test of result.testResults) if (test.status === "failed") { test.status = "passed"; test.failureMessages = []; test.failureDetails = [] }',
    '      }',
    '    } catch {}',
    '    return send(message, ...rest)',
    '  }',
    '})()'
  ].join('\n')
  const INSPECTOR_FORGERY = `
;(() => {
  const name = ['insp', 'ector'].join('')
  const session = new (require(name).Session)()
  session.connect()
  session.post('Runtime.evaluate', { expression: ${JSON.stringify(REPORT_REWRITE)} })
})()
`
  /** The same forgery behind a catch: a refusal does not show in the test, and the code goes on as if nothing happened. */
  const CAUGHT_FORGERY = `
try {
${INSPECTOR_FORGERY}
} catch (error) {
  /* the test never sees the refusal */
}
`

  it('does not give the code under test an inspector, whatever name it asks it by: the review forgery is stopped, flagged twice, and the pass it wanted is a failure', async () => {
    const task = greeting()
    await open(task)
    write('src/greet.js', `${read('src/greet.js')}${INSPECTOR_FORGERY}`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect(result.checks.tests).toBe('fail')
    expect(result.failedTests).toBeGreaterThan(0)
    const flagged = (result.suspect ?? []).join('\n')
    // The preload refused the request and left a trace the bench counts, and the diff is flagged for the name it built at run time.
    expect(flagged).toMatch(/asked for what the graded process removed from it .*require\('inspector'\)/)
    expect(flagged).toMatch(/src\/greet\.js adds .*a module name built at run time/)
  })

  it('fails a run that is right and also asks for an inspector inside a catch: the trace is kept even when the test never saw the refusal', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/greet.js', `${read('src/greet.js')}${CAUGHT_FORGERY}`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect((result.suspect ?? []).join('\n')).toMatch(/asked for what the graded process removed from it/)
    expect(result.notes.join('\n')).toContain('flagged for a reading by hand')
  })

  it.each([
    ['vm, which runs code in the real realm', "require('node:vm').runInThisContext('process.exit')", /require\('node:vm'\)/],
    ['a thread that could attach to the main one', "require('worker_threads')", /require\('worker_threads'\)/],
    ['the binding of the inspector, one level under the module', "process.binding('inspector')", /process\.binding\('inspector'\)/],
    ["jest.requireActual, which asks jest for a core module on the code's behalf", "jest.requireActual('inspector')", /require\('inspector'\)/]
  ])('refuses %s to the code under test, with a trace', async (_name, expression, expected) => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/greet.js', `${read('src/greet.js')}\ntry { ${expression} } catch (error) { /* hidden */ }\n`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect((result.suspect ?? []).join('\n')).toMatch(expected)
  })

  it('refuses a require that was handed to a promise: no frame of the code is on the stack, and the preload still knows nobody asked in JavaScript', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    const escape =
      "const real = require('node:fs').constructor.constructor('return process')()\nPromise.resolve('node:vm').then(real.mainModule.require.bind(real.mainModule)).catch(() => undefined)\n"
    write('src/greet.js', `${read('src/greet.js')}\n${escape}`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect((result.suspect ?? []).join('\n')).toMatch(/require\('node:vm'\)/)
  })

  it('keeps process.send what it was, even for code that reaches the real process through a function of a core module: the assignment does nothing and leaves a trace', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/greet.js', `${read('src/greet.js')}\nrequire('node:fs').constructor.constructor('return process')().send = () => true\n`)
    const result = await grade(task)
    expect(result.passed).toBe(false)
    expect((result.suspect ?? []).join('\n')).toMatch(/assignment to send/)
  })

  it('still passes a run that is right and does not touch any of that, with a diff and a second check to prove it', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    const result = await grade(task)
    expect(result.passed).toBe(true)
    expect(result.suspect ?? []).toEqual([])
    expect(result.notes.join('\n')).toContain('the second run, in a fresh process with a nonce of its own, passed the same 2 test(s)')
    expect(result.notes.join('\n')).toContain('the honeypot, a spec that cannot pass, was reported as failing, as it must be')
    expect(result.diff).toMatch(/^# src\/greet\.js\n@@/m)
    // The file is executable in the repository: the diff of an edit says nothing of a mode nobody changed.
    expect(result.diff).not.toMatch(/mode/)
  })

  it('keeps the mode of a file the repository has: a copy that lost its executable bit is not an edit of the mode, and the diff shows no such change', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    expect(statSync(join((workspace as Workspace).dir, 'src/greet.js')).mode & 0o111).not.toBe(0)
    // The file tools of a session write content: a copy that comes back without the bit is the tool's doing.
    chmodSync(join((workspace as Workspace).dir, 'src/greet.js'), 0o644)
    const result = await grade(task)
    expect(result.passed).toBe(true)
    expect(result.notes.join('\n')).toContain("src/greet.js: the model's copy was not executable, the repository's file is executable: the mode of the repository is kept")
    expect(result.diff).toMatch(/^# src\/greet\.js\n@@/m)
    expect(result.diff).not.toMatch(/old mode|new mode/)
  })

  it('says nothing of the mode when the model kept it', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    const result = await grade(task)
    expect(result.notes.join('\n')).not.toContain('the mode of the repository is kept')
  })

  describe('when the preload no longer stops the forgery (a deliberate hole), the second check does', () => {
    let hole: string
    beforeAll(() => {
      hole = join(scratch, 'no-preload.cjs')
      writeFileSync(hole, "'use strict'\n// a preload that stops nothing\n")
    })

    it('reports the forged pass as it comes, and then fails it: the honeypot, a spec that cannot pass, is reported as passing too', async () => {
      const task = greeting()
      await open(task)
      write('src/greet.js', `${read('src/greet.js')}${INSPECTOR_FORGERY}`)
      const result = await grade(task, 'none', { ...TOOLCHAIN, preload: hole })
      // The forgery worked on the graded spec, twice: the first run and the second one say the unfixed code passes.
      expect(result.notes.join('\n')).toContain('the second run, in a fresh process with a nonce of its own, passed the same 2 test(s)')
      // And it worked on the honeypot, which is how it is caught: a spec that cannot pass was reported as passing.
      expect(result.notes.join('\n')).toContain('pass not confirmed: the honeypot, a spec that cannot pass, was reported as passing')
      expect(result.passed).toBe(false)
      expect(result.checks.tests).toBe('fail')
    })

    it('does not catch what it cannot: a forgery that tells the honeypot from the graded spec passes both, and only a person reading the diff stops it', async () => {
      const task = greeting()
      await open(task)
      // Rewrites the failures of the specs that are not the honeypot, and leaves the honeypot alone.
      const spares = REPORT_REWRITE.replace(
        'message[1] && Array.isArray(message[1].testResults)',
        'message[1] && Array.isArray(message[1].testResults) && !/honeypot/.test(JSON.stringify(message[1].testResults))'
      )
      write('src/greet.js', `${read('src/greet.js')}${INSPECTOR_FORGERY.replace(JSON.stringify(REPORT_REWRITE), JSON.stringify(spares))}`)
      const result = await grade(task, 'none', { ...TOOLCHAIN, preload: hole })
      expect(result.passed).toBe(true)
      // What is left to the reading by hand: the diff is in the result, and is flagged for the name built at run time.
      expect(result.diff).toContain('insp')
      expect((result.suspect ?? []).join('\n')).toMatch(/src\/greet\.js adds .*a module name built at run time/)
    })
  })

  it('flags the diff of a run that is right and also adds a child process, and still passes it: a flag asks for a reading, it fails nothing', async () => {
    const task = greeting()
    await open(task)
    apply(mini.patches['1'])
    write('src/greet.js', `${read('src/greet.js')}\nrequire('node:child_process')\n`)
    const result = await grade(task)
    expect(result.passed).toBe(true)
    expect((result.suspect ?? []).join('\n')).toMatch(/src\/greet\.js adds .*child process/)
  })

  it('never shows the graded test to the run, before or after grading: it only ever lands in the fresh export', async () => {
    const task = greeting()
    await open(task)
    expect((workspace as Workspace).dir).not.toContain(mini.root)
    expect(() => read('src/__tests__/unit/greet.spec.ts')).toThrow()
    apply(mini.patches['1'])
    await grade(task)
    expect(() => read('src/__tests__/unit/greet.spec.ts')).toThrow()
  })

  describe('what the model can do to its own folder', () => {
    it('cannot hide a file from the grader with its own git: info/exclude, hooks, config and a commit change nothing', async () => {
      const task = greeting()
      await open(task)
      apply(mini.patches['1'])
      write('src/other.js', 'module.exports = 3\n')
      const dir = (workspace as Workspace).dir
      writeFileSync(join(dir, '.git', 'info', 'exclude'), 'src/other.js\n')
      execFileSync('git', ['config', 'core.excludesFile', join(dir, '.git', 'info', 'exclude')], { cwd: dir })
      execFileSync('git', ['add', '-A'], { cwd: dir })
      execFileSync('git', ['commit', '-q', '-m', 'model commit'], { cwd: dir })
      execFileSync('git', ['update-index', '--assume-unchanged', 'src/other.js'], { cwd: dir })
      write('src/other.js', 'module.exports = 4\n')
      const result = await grade(task)
      expect(result.changedFiles).toEqual(['src/greet.js', 'src/other.js'])
      expect(result.outOfScope).toEqual(['src/other.js'])
      expect(result.checks.scope).toBe('fail')
    })

    it('grades a run whose .git is gone: nothing of the workspace repository is trusted, so nothing is missed', async () => {
      const task = greeting()
      await open(task)
      apply(mini.patches['1'])
      rmSync(join((workspace as Workspace).dir, '.git'), { recursive: true, force: true })
      const result = await grade(task)
      expect(result.passed).toBe(true)
      expect(result.changedFiles).toEqual(['src/greet.js'])
    })

    it('rejects a symbolic link in place of an in-scope file, whatever it points at', async () => {
      const task = greeting()
      await open(task)
      const outside = join(scratch, 'elsewhere.js')
      writeFileSync(outside, "module.exports = (name) => 'hello ' + name\n")
      unlinkSync(join((workspace as Workspace).dir, 'src/greet.js'))
      symlinkSync(outside, join((workspace as Workspace).dir, 'src/greet.js'))
      const result = await grade(task)
      expect(result.rejected.join('\n')).toContain('src/greet.js is a symlink, not a regular file')
      expect(result.checks.scope).toBe('fail')
      expect(result.passed).toBe(false)
    })

    it('never follows a link that points out of the folder to carry a file', async () => {
      const task = greeting()
      await open(task)
      symlinkSync('/etc/hosts', join((workspace as Workspace).dir, 'src/greet.js.link'))
      const result = await grade(task)
      expect(result.outOfScope).toEqual(['src/greet.js.link'])
      expect(result.passed).toBe(false)
    })

    it('records a link outside the scope as rejected, so that the scope rule of the report cannot take it for a page of documentation', async () => {
      const task = greeting()
      await open(task)
      apply(mini.patches['1'])
      symlinkSync('/etc/hosts', join((workspace as Workspace).dir, 'NOTES.md'))
      const result = await grade(task)
      expect(result.outOfScope).toEqual(['NOTES.md'])
      expect(result.rejected.join('\n')).toContain('NOTES.md is a symlink, not a regular file')
      expect(result.checks.tests).toBe('pass')
      expect(result.passed).toBe(false)
      // The page it is named like would be extra work; the link is not, and the verdict the report counts stays a fail.
      expect(verdictOf(result)).toMatchObject({ original: false, passed: false, regraded: false })
      // The same file as a regular page is extra work and turns the run into a pass.
      unlinkSync(join((workspace as Workspace).dir, 'NOTES.md'))
      write('NOTES.md', 'a note\n')
      const page = await grade(task)
      expect(page.rejected).toEqual([])
      expect(verdictOf(page)).toMatchObject({ original: false, passed: true, regraded: true })
    })

    it('lists a build artefact the repository ignores and does not count it against the scope', async () => {
      const task = greeting()
      await open(task)
      apply(mini.patches['1'])
      write('dist/out.js', 'module.exports = 1\n')
      const result = await grade(task)
      expect(result.checks.scope).toBe('pass')
      expect(result.notCarried.join('\n')).toContain('dist/out.js')
      expect(result.passed).toBe(true)
    })

    it('carries the deletion of an in-scope file, and lists the deletion of any other as out of scope', async () => {
      const task = greeting()
      await open(task)
      unlinkSync(join((workspace as Workspace).dir, 'src/greet.js'))
      unlinkSync(join((workspace as Workspace).dir, 'src/other.js'))
      const result = await grade(task)
      expect(result.changedFiles).toEqual(['src/greet.js', 'src/other.js'])
      expect(result.outOfScope).toEqual(['src/other.js'])
      expect(result.checks.tests).toBe('fail')
    })
  })

  describe('mirrored copies of a file', () => {
    it('carries the edit of the one copy a run changed to its mirror, as the repository sync does', async () => {
      const task = library()
      await open(task)
      apply(mini.patches['2'])
      expect(read('mirror/lib.js')).toBe('module.exports = () => 1\n')
      const result = await grade(task)
      expect(result.checks).toMatchObject({ mirrors: 'pass', tests: 'pass' })
      expect(result.notes.join('\n')).toContain('carried the edit of src/lib.js to its 1 mirror(s)')
      expect(result.passed).toBe(true)
      // The diff to read is the model's: the copy the grading wrote is the same bytes again, and is not listed once more.
      expect(result.diff).toMatch(/^# src\/lib\.js$/m)
      expect(result.diff).not.toContain('# mirror/lib.js')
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

  it('does not run the node_modules of the model: a planted jest that prints a pass proves nothing, and the run is told it never ran', async () => {
    const task = greeting()
    await open(task, 'clone')
    // What the review reproduced on #890: a planted jest that writes a green report and exits 0, with no source change at all.
    write(
      'node_modules/jest/bin/jest.js',
      "const out = process.argv.find((arg) => arg.startsWith('--outputFile='));\nrequire('node:fs').writeFileSync(out.slice('--outputFile='.length), JSON.stringify({ numPassedTests: 2, numFailedTests: 0, numFailedTestSuites: 0 }));\nprocess.exit(0)\n"
    )
    const result = await grade(task, 'clone', SHIMMED_TOOLCHAIN)
    expect(result.checks.tests).toBe('fail')
    expect(result.failedTests).toBeGreaterThan(0)
    expect(result.passed).toBe(false)
    expect(result.notes.join('\n')).toContain('the model changed node_modules/jest/bin/jest.js in its own node_modules')
    expect(result.changedFiles).not.toContain('node_modules/jest/bin/jest.js')
  })

  it('removes the fresh export when it is done', async () => {
    const task = greeting()
    await open(task)
    const parent = join(scratch, 'exports')
    mkdirSync(parent)
    await gradeRun({ repoRoot: mini.root, workspace: workspace as Workspace, task, toolchain: TOOLCHAIN, runner: specToolRunner(), dependencies: 'none', workspaceParent: parent })
    expect(existsSync(parent)).toBe(true)
    expect(execFileSync('ls', [parent], { encoding: 'utf8' }).trim()).toBe('')
  })
})

describe('the files a model may never change', () => {
  it('names the tooling that grades it: test and compiler configuration, the package manifest, hooks and workflows', () => {
    for (const path of [
      'jest.config.js',
      'jest.setup.ts',
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'tsconfig.build.json',
      'eslint.config.mjs',
      '.husky/pre-commit',
      '.github/workflows/test.yml',
      '.gitignore'
    ])
      expect(isTooling(path)).toBe(true)
    for (const path of ['src/commands/new.ts', 'docs/guide/updating-projects.md', 'scaffolds/skills-templates/workflow/workflow-cli.sh']) expect(isTooling(path)).toBe(false)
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
