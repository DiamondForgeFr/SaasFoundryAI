import { execFileSync } from '../../helpers/bounded-child'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { loadCorpus, promptDigestFor, renderPrompt, selectTasks, taskIssues } from '../../../../tests/bench/corpus'
import { globToRegExp } from '../../../../tests/bench/grade'
import { neededFiles } from '../../../../tests/bench/protected'
import type { BenchTask } from '../../../../tests/bench/types'
import { ALTERNATES_DIRECTORY, alternatePatchOf } from '../../../../tests/bench/verify'

// #934 — the corpus is sixteen tickets this repository fixed, each with the test that grades it: twelve of an ordinary day's work and four hard ones (several files,
// a design to find, a case a quick reading misses). Nothing here calls a model.

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const EASY_TICKETS = [562, 834, 838, 839, 866, 882, 890, 895, 903, 913, 914, 920]
/** The hard tasks, to tell weaker candidates and efforts apart: each has a second solution on file, `tests/bench/alternates/<ticket>.patch`. */
const HARD_TICKETS = [1152, 1301, 1445, 1479]
const CORPUS_TICKETS = [...EASY_TICKETS, ...HARD_TICKETS]

const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const hasCommit = (sha: string): boolean => {
  try {
    git('cat-file', '-e', `${sha}^{commit}`)
    return true
  } catch {
    return false
  }
}

const corpus = loadCorpus()
// A shallow clone (the CI checkout) has none of the corpus history: the checks that read it are skipped there, and run on any full clone.
const historyPresent = corpus.every((task) => hasCommit(task.preFix) && hasCommit(task.fix))
const withHistory = historyPresent ? it : it.skip

const base = (): BenchTask => structuredClone(corpus[0])

describe('the replay corpus', () => {
  it('holds the sixteen tickets chosen, each with its fix and its pre-fix commit', () => {
    expect(corpus.map((task) => task.ticket)).toEqual(CORPUS_TICKETS)
    for (const task of corpus) {
      expect(task.preFix).toMatch(/^[0-9a-f]{40}$/)
      expect(task.fix).toMatch(/^[0-9a-f]{40}$/)
      expect(task.preFix).not.toBe(task.fix)
    }
  })

  it('has scoped edits, bug fixes and multi-file features, the kinds of the routing grid it informs', () => {
    expect(corpus.filter((task) => task.kind === 'scoped-edit').map((task) => task.ticket)).toEqual([866, 890, 903, 913])
    expect(corpus.filter((task) => task.kind === 'bug-fix').map((task) => task.ticket)).toEqual([562, 834, 838, 839, 882, 895, 914, 920, 1152, 1445])
    expect(corpus.filter((task) => task.kind === 'multi-file-feature').map((task) => task.ticket)).toEqual([1301, 1479])
  })

  // What the hard tasks are for: several source files to change, and a hidden spec that reads behaviour, so that a weaker candidate can fail for a real reason.
  it.each(HARD_TICKETS)('makes #%i a task of several source files: its real fix changes at least three inside the scope', (ticket) => {
    const task = corpus.find((entry) => entry.ticket === ticket) as BenchTask
    expect((task.needed ?? []).length).toBeGreaterThanOrEqual(3)
    expect(task.tests.reduce((sum, test) => sum + test.minExecuted, 0)).toBeGreaterThanOrEqual(19)
  })

  it('leaves the twelve tasks of the first corpus as they were: a hard task is an addition, never a change to one of them', () => {
    expect(corpus.filter((task) => EASY_TICKETS.includes(task.ticket))).toHaveLength(12)
    expect(corpus.filter((task) => !EASY_TICKETS.includes(task.ticket)).map((task) => task.ticket)).toEqual(HARD_TICKETS)
  })

  it('has a second solution on file for each hard task, and for no ticket that is not in the corpus', () => {
    for (const ticket of HARD_TICKETS) expect(alternatePatchOf(ticket)).not.toBeNull()
    const files = readdirSync(ALTERNATES_DIRECTORY)
    expect(files.sort()).toEqual(HARD_TICKETS.map((ticket) => `${ticket}.patch`))
  })

  // `verify --alternates` grades each patch for real; this is the part of it that costs nothing and needs no history: a second solution is a patch of source files of the scope.
  it.each(HARD_TICKETS)('keeps the second solution of #%i inside the scope of the task and out of its spec files', (ticket) => {
    const task = corpus.find((entry) => entry.ticket === ticket) as BenchTask
    const patch = readFileSync(alternatePatchOf(ticket) as string, 'utf8')
    const paths = [...patch.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((match) => match[1])
    expect(paths.length).toBeGreaterThanOrEqual(2)
    for (const path of paths) {
      expect({ path, inScope: task.inScope.some((glob) => globToRegExp(glob).test(path)) }).toEqual({ path, inScope: true })
      expect(task.fixFiles).not.toContain(path)
      expect(path).not.toMatch(/__tests__|\.spec\.ts$/)
    }
    // It reads like a patch of this repository (a hunk is there), and carries no byte of the reference: another file name, another change.
    expect(patch).toContain('@@ ')
    expect(patch).not.toContain(task.fix)
  })

  it.each(CORPUS_TICKETS)('records that the graded tests of #%i failed before the fix and passed after it', (ticket) => {
    const { verification, tests } = corpus.find((task) => task.ticket === ticket) as BenchTask
    expect(verification).toBeDefined()
    expect(verification?.before.failed).toBeGreaterThan(0)
    expect(verification?.after.failed).toBe(0)
    expect(verification?.after.executed).toBeGreaterThanOrEqual(tests.reduce((sum, test) => sum + test.minExecuted, 0))
    expect(verification?.before.executed).toBe(verification?.after.executed)
  })

  it.each(CORPUS_TICKETS)('keeps #%i only because its graded tests were proven inside the grading sandbox, not outside it', (ticket) => {
    const { verification } = corpus.find((task) => task.ticket === ticket) as BenchTask
    expect(verification?.sandboxed).toBe(true)
  })

  it.each(CORPUS_TICKETS)('states in the prompt of #%i every message its tests pin', (ticket) => {
    const task = corpus.find((entry) => entry.ticket === ticket) as BenchTask
    const prompt = renderPrompt(task)
    for (const pinned of task.pinned) expect(prompt).toContain(pinned)
  })

  it('has a pinned message for every task whose tests assert on a message, which is every one but #882 (it asserts on hashes)', () => {
    expect(corpus.filter((task) => task.pinned.length === 0).map((task) => task.ticket)).toEqual([882])
  })

  // The replay of 2026-12-24 failed #920 on a model that read `gh issue view --json state` as the JSON the real `gh` prints: the stand-in of the hidden spec prints a bare word, and the prompt never said so. That failure was the corpus's, not the model's.
  it('says in the prompt of #920 that the stand-in answers a bare word, and in the prompt of #562 which call its stand-ins read', () => {
    const view = renderPrompt(corpus.find((entry) => entry.ticket === 920) as BenchTask)
    expect(view).toContain('`gh issue view <n> --json state --jq .state`')
    expect(view).toContain('bare word `OPEN` or `CLOSED`')
    expect(view).toContain('never a JSON object')
    const patch = renderPrompt(corpus.find((entry) => entry.ticket === 562) as BenchTask)
    expect(patch).toContain('`gh api repos/<repo>/issues/<n> -X PATCH -F milestone=<number>` with `--jq` after those arguments')
  })

  it.each(CORPUS_TICKETS)('shows the model nothing of the fix in the prompt of #%i', (ticket) => {
    const task = corpus.find((entry) => entry.ticket === ticket) as BenchTask
    const prompt = renderPrompt(task)
    expect(prompt).not.toContain(task.fix)
    expect(prompt).not.toContain(task.preFix)
    for (const file of task.fixFiles) expect(prompt).not.toContain(file)
    expect(prompt).not.toMatch(/\b(describe|it|test)\(['"`]/)
    expect(prompt).not.toContain('expect(')
  })

  it('gives every candidate the same prompt: it is a function of the task alone', () => {
    const task = base()
    expect(renderPrompt(task)).toBe(renderPrompt(structuredClone(task)))
    expect(renderPrompt(task)).toContain('Work only inside the current directory. There is no network and nothing to push.')
  })

  it('never lists a graded test file as a place the model may edit', () => {
    for (const task of corpus) {
      for (const file of task.fixFiles) expect(task.inScope.some((glob) => glob === file)).toBe(false)
    }
  })

  it('names the mirrored copies of every shell script it grades', () => {
    for (const ticket of [562, 838, 839, 920]) {
      const task = corpus.find((entry) => entry.ticket === ticket) as BenchTask
      expect(task.mirrors).toHaveLength(1)
      expect(task.mirrors[0]).toHaveLength(3)
      // The model edits the template copy, the first of the group: the `.claude` copy is one the host refuses to write, and the grading writes it (protected.spec.ts).
      expect(task.mirrors[0][0]).toMatch(/^scaffolds\/skills-templates\//)
      expect(task.mirrors[0].some((path) => path.startsWith('.claude/skills/'))).toBe(true)
      expect(task.mirrors[0].some((path) => path.startsWith('.agents/skills/'))).toBe(true)
    }
  })

  withHistory('has, for every task, a fix that is a single commit on top of its pre-fix commit', () => {
    for (const task of corpus) expect(git('rev-parse', `${task.fix}^`)).toBe(task.preFix)
  })

  // `needed` is data, because a scope is a glob and a glob names the paths a model invents: it must be what the real fix changed inside the scope.
  withHistory('lists as `needed`, for every task, the files its real fix changes inside its scope, a spec and a graded file apart', () => {
    for (const task of corpus) {
      const changed = git('diff', '--name-only', '--no-renames', task.preFix, task.fix).split('\n').filter(Boolean)
      expect({ ticket: task.ticket, needed: task.needed }).toEqual({ ticket: task.ticket, needed: neededFiles(task, changed) })
    }
  })

  withHistory('has pinned messages that are in the tests of the fix, not invented by the task file', () => {
    for (const task of corpus) {
      const tests = task.fixFiles.map((file) => git('show', `${task.fix}:${file}`)).join('\n')
      for (const pinned of task.pinned) expect(tests).toContain(pinned)
    }
  })
})

// The prompt of a task that runs have been made with is part of what those runs measured: a run is merged with another only when both were asked the same thing. The twelve
// tasks of the first corpus keep the digest of the prompt their runs were asked; changing one of those prompts means bumping its `promptRevision`, and this pin then moves
// with it, in the same commit, on purpose. The four hard tasks are not pinned: some of them were run in one bench, and a change to their prompt bumps `promptRevision` (#1152 is at 2).
const HARD_TASKS = [1152, 1301, 1445, 1479]
const PINNED_PROMPTS: Record<number, { sandboxed: string; none: string }> = {
  562: { sandboxed: '8a7142523504dd8a', none: 'b02818afdea6ff5a' },
  834: { sandboxed: '64afd21ee8672d2e', none: '43bf26c7007824d6' },
  838: { sandboxed: '2d699062c7c1834f', none: 'fc26990210aa458e' },
  839: { sandboxed: 'd22d963dff471e96', none: '100476ec0157d25d' },
  866: { sandboxed: 'b78ea13545d10a9e', none: 'a91f9ac176757b33' },
  882: { sandboxed: '073a21ba4091187f', none: '45b50e4df2134ef8' },
  890: { sandboxed: '6f7fe08e9a6908f5', none: '6e35163069a45182' },
  895: { sandboxed: 'ff6a79ba10057dda', none: '89458fe61e469826' },
  903: { sandboxed: 'f7e27222e5262273', none: '8f7c4a50335856df' },
  913: { sandboxed: '9e7e0c660da65046', none: 'eccd3b8152130ce2' },
  914: { sandboxed: '69e5776f43a90699', none: 'e65b572667254d5c' },
  920: { sandboxed: 'c81acd075d328b00', none: 'c4035df5d27a1329' }
}

describe('the prompts of the tasks that runs were made with', () => {
  const earlier = loadCorpus().filter((task) => !HARD_TASKS.includes(task.ticket))

  it('pins the twelve earlier tasks, and no more', () => {
    expect(earlier.map((task) => task.ticket).sort((a, b) => a - b)).toEqual(
      Object.keys(PINNED_PROMPTS)
        .map(Number)
        .sort((a, b) => a - b)
    )
  })

  it('fails when the prompt of an earlier task changes without its pin', () => {
    const actual = Object.fromEntries(earlier.map((task) => [task.ticket, { sandboxed: promptDigestFor(task, 'sandboxed'), none: promptDigestFor(task, 'none') }]))
    expect(actual).toEqual(PINNED_PROMPTS)
  })
})

describe('the rules a task file must meet', () => {
  it('accepts the tasks of the corpus', () => {
    for (const task of corpus) expect(taskIssues(task)).toEqual([])
  })

  it('refuses a pinned message the prompt does not state', () => {
    const task = base()
    task.pinned = [...task.pinned, 'a message the text never says']
    expect(taskIssues(task).join('\n')).toContain('the graded tests pin "a message the text never says" and the prompt does not state it')
  })

  it('refuses a commit that is not a full id, and a kind the grid does not have', () => {
    const task = base()
    expect(taskIssues({ ...task, fix: 'abc1234' }).join('\n')).toContain('/fix')
    expect(taskIssues({ ...task, kind: 'planning' }).join('\n')).toContain('/kind')
  })

  it('refuses a task whose fix is its own pre-fix commit', () => {
    const task = base()
    expect(taskIssues({ ...task, fix: task.preFix })).toContain('preFix and fix are the same commit')
  })

  it('refuses a graded test that is not among the files copied from the fix', () => {
    const task = base()
    task.fixFiles = ['src/__tests__/unit/other.spec.ts']
    expect(taskIssues(task).join('\n')).toContain('is graded but not in fixFiles')
  })

  it('refuses a task that grades no test, and a test that may run zero cases', () => {
    const task = base()
    expect(taskIssues({ ...task, tests: [] }).join('\n')).toContain('/tests')
    expect(taskIssues({ ...task, tests: [{ ...task.tests[0], minExecuted: 0 }] }).join('\n')).toContain('minExecuted')
  })

  it('selects tasks by ticket and names the one that is not in the corpus', () => {
    expect(selectTasks(corpus, [903, 890]).map((task) => task.ticket)).toEqual([903, 890])
    expect(selectTasks(corpus)).toHaveLength(16)
    expect(() => selectTasks(corpus, [1, 890])).toThrow('Not in the corpus: #1')
  })

  it('keeps the schema file in step with the task type: every required field is described', () => {
    const schema = JSON.parse(readFileSync(join(ROOT, 'tests/bench/task.schema.json'), 'utf8')) as { required: string[]; properties: Record<string, unknown> }
    for (const field of schema.required) expect(schema.properties).toHaveProperty(field)
  })
})
