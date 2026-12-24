import { execFileSync } from './bounded-child'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { seatbeltRunner, UNSANDBOXED_FOR_SPECS_ONLY, type ToolRunner } from '../../../tests/bench/tool'
import type { BenchTask } from '../../../tests/bench/types'

/**
 * Fixtures of the replay bench specs (#934): a stand-in `claude` and a three-commit repository small enough to run the real
 * jest on in a second. No spec of the bench calls a model or spends anything.
 */

const STUB_SOURCE = resolve(__dirname, '..', '..', '..', 'tests', 'bench', 'stub', 'claude-stub.cjs')
export const RECORDED_HELP = readFileSync(resolve(__dirname, '..', '..', '..', 'tests', 'bench', 'fixtures', 'claude-help-2.1.357.txt'), 'utf8')

export interface StubCall {
  args: string[]
  env: Record<string, string>
  prompt: string
  cwd: string
  ticket?: string
  model?: string
  /** The process id of the stub, for a spec that checks it is gone. */
  pid?: number
  /** Output of the commands the scenario's `probes` ran inside the workspace. */
  probes: Record<string, { status: number | null; stdout: string; stderr: string }>
}

export interface Stub {
  bin: string
  calls(): StubCall[]
}

/** Copies the stub to `<directory>/claude` beside its scenario. `help` defaults to the help of the recorded Claude Code. */
export function makeStub(directory: string, scenario: Record<string, unknown> = {}): Stub {
  mkdirSync(directory, { recursive: true })
  const bin = join(directory, 'claude')
  copyFileSync(STUB_SOURCE, bin)
  chmodSync(bin, 0o755)
  // The stub prices its tokens at the shipped catalogue, so that a cost it reports matches the tokens it reports.
  const catalogue = JSON.parse(readFileSync(resolve(__dirname, '..', '..', 'harness', 'model-prices.json'), 'utf8')) as { models: Record<string, unknown> }
  writeFileSync(join(directory, 'scenario.json'), JSON.stringify({ help: RECORDED_HELP, prices: catalogue.models, ...scenario }, null, 2))
  return {
    bin,
    calls: () => {
      try {
        return readdirSync(join(directory, 'calls'))
          .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
          .map((name) => JSON.parse(readFileSync(join(directory, 'calls', name), 'utf8')) as StubCall)
      } catch {
        return []
      }
    }
  }
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

export interface MiniRepository {
  root: string
  commits: { bug: string; greet: string; lib: string }
  tasks: BenchTask[]
  /** Patches of the non-test part of each fix, by ticket, for the stub to apply. */
  patches: Record<string, string>
}

const spec = (body: string): string => `${body}\n`

/**
 * A repository whose "tickets" are fixed in two commits: a typo in a greeting (#1) and a value that lives in two mirrored
 * copies (#2). Its specs are plain JavaScript under a `.spec.ts` name and its jest config has no transform, so the real
 * jest runs them without a TypeScript toolchain.
 */
export function makeMiniRepository(root: string): MiniRepository {
  mkdirSync(root, { recursive: true })
  const write = (path: string, content: string): void => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git(root, 'init', '-q')
  git(root, 'config', 'user.name', 'fixture')
  git(root, 'config', 'user.email', 'fixture@localhost')
  git(root, 'config', 'commit.gpgsign', 'false')
  write('.gitignore', 'dist/\nnode_modules/\n')
  write('package.json', '{ "name": "mini", "version": "1.0.0" }\n')
  write('jest.config.js', "module.exports = { projects: [{ displayName: 'unit', rootDir: __dirname, testMatch: ['<rootDir>/src/__tests__/unit/**/*.spec.ts'], transform: {} }] }\n")
  write('src/greet.js', "module.exports = (name) => 'helo ' + name\n")
  // Executable, as the shell scripts of the real corpus are: the grading must keep the mode of a file the repository already has (the specs of the mode).
  chmodSync(join(root, 'src/greet.js'), 0o755)
  write('src/other.js', 'module.exports = 1\n')
  write('src/lib.js', 'module.exports = () => 1\n')
  write('mirror/lib.js', 'module.exports = () => 1\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'bug')
  const bug = git(root, 'rev-parse', 'HEAD')

  write('src/greet.js', "module.exports = (name) => 'hello ' + name\n")
  write(
    'src/__tests__/unit/greet.spec.ts',
    spec(
      "test('greets with the right word', () => { expect(require('../../greet')('ann')).toBe('hello ann') })\ntest('keeps the name', () => { expect(require('../../greet')('bob')).toContain('bob') })"
    )
  )
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fix greeting')
  const greet = git(root, 'rev-parse', 'HEAD')

  write('src/lib.js', 'module.exports = () => 2\n')
  write('mirror/lib.js', 'module.exports = () => 2\n')
  write('src/__tests__/unit/lib.spec.ts', spec("test('lib answers two', () => { expect(require('../../../mirror/lib')()).toBe(2) })"))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fix lib')
  const lib = git(root, 'rev-parse', 'HEAD')

  const patches: Record<string, string> = {}
  const patch = (name: string, from: string, to: string, ...paths: string[]): string => {
    const file = join(root, '..', `${name}.patch`)
    writeFileSync(file, execFileSync('git', ['diff', from, to, '--', ...paths], { cwd: root, encoding: 'utf8' }))
    return file
  }
  patches['1'] = patch('greet', bug, greet, 'src/greet.js')
  // Only one of the two mirrored copies: the grader must carry the edit to the other.
  patches['2'] = patch('lib', greet, lib, 'src/lib.js')

  const tasks: BenchTask[] = [
    {
      ticket: 1,
      title: 'The greeting has a typo',
      kind: 'scoped-edit',
      preFix: bug,
      fix: greet,
      issue: 'The greeting says "helo" where it must say "hello".',
      pinned: ['hello'],
      notes: [],
      tests: [{ project: 'unit', file: 'src/__tests__/unit/greet.spec.ts', minExecuted: 2 }],
      fixFiles: ['src/__tests__/unit/greet.spec.ts'],
      inScope: ['src/greet.js'],
      needed: ['src/greet.js'],
      mirrors: []
    },
    {
      ticket: 2,
      title: 'The library answers one instead of two',
      kind: 'bug-fix',
      preFix: greet,
      fix: lib,
      issue: 'The library answers 1. It must answer 2, in every copy of it.',
      pinned: [],
      notes: [],
      tests: [{ project: 'unit', file: 'src/__tests__/unit/lib.spec.ts', minExecuted: 1 }],
      fixFiles: ['src/__tests__/unit/lib.spec.ts'],
      inScope: ['src/lib.js'],
      needed: ['src/lib.js'],
      mirrors: [['src/lib.js', 'mirror/lib.js']]
    }
  ]
  return { root, commits: { bug, greet, lib }, tasks, patches }
}

/**
 * The jest of this checkout, which the grader runs against a workspace that has no `node_modules` of its own. It is the REAL path: the
 * snapshot the commit hook validates in links each package of `node_modules` to the checkout's, and Seatbelt matches the path a file
 * really has, so the profile must name that one.
 */
export const REAL_JEST = realpathSync(resolve(__dirname, '..', '..', '..', 'node_modules', 'jest', 'bin', 'jest.js'))

/** The `node_modules` the real jest lives in: a sandboxed spec re-opens it for reading. */
export const CHECKOUT_NODE_MODULES = resolve(dirname(REAL_JEST), '..', '..')

/** Whether this machine can run the sandbox the grader insists on (macOS with `sandbox-exec`). The sandbox specs skip elsewhere. */
export const SANDBOX_AVAILABLE = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')

/** `describe` for what only a machine with the OS sandbox can prove. */
export const describeSandboxed: jest.Describe = SANDBOX_AVAILABLE ? describe : describe.skip

/**
 * The runner a spec of the grading LOGIC uses: the real Seatbelt profile where this machine has one, so the logic is
 * tested as it runs, and the loud, specs-only runner elsewhere. The sandbox itself is proven by `sandbox.spec.ts`, on macOS.
 */
export function specToolRunner(): ToolRunner {
  return SANDBOX_AVAILABLE ? seatbeltRunner({ readPaths: [CHECKOUT_NODE_MODULES] }) : UNSANDBOXED_FOR_SPECS_ONLY
}

/**
 * A `node_modules/jest` in a repository, that hands over to the real jest: what a clone of a real checkout's `node_modules`
 * gives a grading folder. The grader's own toolchain path is relative to it, as in a real run.
 */
export function plantJestShim(root: string): void {
  const file = join(root, 'node_modules', 'jest', 'bin', 'jest.js')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `require(${JSON.stringify(REAL_JEST)})\n`)
}

/**
 * The row of a table of a bench report, read by the name of its columns: the section is the `## <heading>` that holds the table, the row is the one whose
 * first cell is `first`. It throws when the section, the table or the row is not there, or when the row has not as many cells as the header has columns: a
 * spec that reads a table must fail when the table changes shape, never pass because nothing matched.
 */
export function tableRow(markdown: string, heading: string, first: string): Record<string, string> {
  const lines = markdown.split('\n')
  const start = lines.indexOf(`## ${heading}`)
  if (start === -1) throw new Error(`the report has no "${heading}" section`)
  const cells = (line: string): string[] =>
    line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())
  const header = lines.slice(start + 1).find((line) => line.startsWith('|'))
  if (!header) throw new Error(`the "${heading}" section has no table`)
  const names = cells(header)
  const row = lines.slice(start + 1).find((line) => line.startsWith(`| ${first} |`))
  if (!row) throw new Error(`the "${heading}" table has no row that starts with ${first}`)
  const values = cells(row)
  if (values.length !== names.length) throw new Error(`the row of ${first} has ${values.length} cells under ${names.length} columns`)
  return Object.fromEntries(names.map((name, index) => [name, values[index]]))
}
