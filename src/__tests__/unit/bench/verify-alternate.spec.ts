import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { GradeToolchain } from '../../../../tests/bench/grade'
import { alternatePatchOf, verifyAlternate } from '../../../../tests/bench/verify'
import { CHECKOUT_NODE_MODULES, makeMiniRepository, plantJestShim, REAL_JEST, specToolRunner, type MiniRepository } from '../../helpers/bench-fixtures'

// #934 (hard tasks) — a task is fair only if a solution other than the reference passes it: the second solution of each hard task is a patch on file, and
// `verify --alternates` grades it the way a model's run is graded. The check is proven here on the three-commit repository, with a real jest and no model.

const TOOLCHAIN: GradeToolchain = { jest: REAL_JEST, tsc: 'unused', eslint: 'unused', readPaths: [CHECKOUT_NODE_MODULES] }

/** A unified diff of `src/greet.js` from the typo to a greeting, which says `after` where the file says `helo ' + name`. */
const greetPatch = (after: string): string =>
  `diff --git a/src/greet.js b/src/greet.js\n--- a/src/greet.js\n+++ b/src/greet.js\n@@ -1 +1 @@\n-module.exports = (name) => 'helo ' + name\n+module.exports = (name) => ${after}\n`

describe('the second solution of a task', () => {
  let scratch: string
  let mini: MiniRepository

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-alternate-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
    plantJestShim(mini.root)
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  const patchFile = (name: string, content: string): string => {
    const path = join(scratch, name)
    writeFileSync(path, content)
    return path
  }
  const verify = (patch: string) => verifyAlternate(mini.root, mini.tasks[0], patch, { runner: specToolRunner(), toolchain: TOOLCHAIN, dependencies: 'none' })

  it('finds the patch of a ticket by its number, and none for a ticket without one', () => {
    const directory = join(scratch, 'alternates')
    mkdirSync(directory)
    writeFileSync(join(directory, '1.patch'), greetPatch("['hello', name].join(' ')"))

    expect(alternatePatchOf(1, directory)).toBe(join(directory, '1.patch'))
    expect(alternatePatchOf(2, directory)).toBeNull()
  })

  it('accepts a solution that is written differently from the reference and passes the graded tests', async () => {
    const result = await verify(patchFile('different.patch', greetPatch("['hello', name].join(' ')")))

    expect(result).toEqual({ ticket: 1, ok: true, problems: [], changedFiles: ['src/greet.js'] })
  })

  it('refuses the reference fix itself: it is not a second solution', async () => {
    const result = await verify(mini.patches['1'])

    expect(result.ok).toBe(false)
    expect(result.problems).toEqual(['every file of the second solution is the reference fix, byte for byte: it is not another solution'])
    expect(result.changedFiles).toEqual(['src/greet.js'])
  })

  it('refuses the reference fix with a spec added beside it: only the source files of the scope tell another solution', async () => {
    const addedSpec =
      'diff --git a/src/__tests__/extra.spec.js b/src/__tests__/extra.spec.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/__tests__/extra.spec.js\n@@ -0,0 +1 @@\n+test("extra", () => {})\n'
    const result = await verify(patchFile('reference-and-spec.patch', `${greetPatch("'hello ' + name")}${addedSpec}`))

    expect(result.changedFiles).toContain('src/__tests__/extra.spec.js')
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual(['every file of the second solution is the reference fix, byte for byte: it is not another solution'])
  })

  it('refuses a solution the graded tests fail, with what the grading said', async () => {
    const result = await verify(patchFile('wrong.patch', greetPatch("'hallo ' + name")))

    expect(result.ok).toBe(false)
    expect(result.problems[0]).toContain('the second solution does not pass the grading')
  })

  it('refuses a patch that does not apply to the pre-fix commit', async () => {
    const result = await verify(patchFile('stale.patch', greetPatch("'hello ' + name").replace("'helo ' + name", "'hullo ' + name")))

    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('does not apply to the pre-fix commit')
    expect(result.changedFiles).toEqual([])
  })
})
