import { execFileSync } from '../../helpers/bounded-child'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { loadCorpus, renderPrompt, selectTasks, taskIssues } from '../../../../tests/bench/corpus'
import { neededFiles } from '../../../../tests/bench/protected'
import type { BenchTask } from '../../../../tests/bench/types'

// #934 — the corpus is twelve tickets this repository fixed, each with the test that grades it. Nothing here calls a model.

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const CORPUS_TICKETS = [562, 834, 838, 839, 866, 882, 890, 895, 903, 913, 914, 920]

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
  it('holds the twelve tickets chosen, each with its fix and its pre-fix commit', () => {
    expect(corpus.map((task) => task.ticket)).toEqual(CORPUS_TICKETS)
    for (const task of corpus) {
      expect(task.preFix).toMatch(/^[0-9a-f]{40}$/)
      expect(task.fix).toMatch(/^[0-9a-f]{40}$/)
      expect(task.preFix).not.toBe(task.fix)
    }
  })

  it('has scoped edits and bug fixes, the two kinds of the routing grid it informs', () => {
    expect(corpus.filter((task) => task.kind === 'scoped-edit').map((task) => task.ticket)).toEqual([866, 890, 903, 913])
    expect(corpus.filter((task) => task.kind === 'bug-fix')).toHaveLength(8)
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
    expect(selectTasks(corpus)).toHaveLength(12)
    expect(() => selectTasks(corpus, [1, 890])).toThrow('Not in the corpus: #1')
  })

  it('keeps the schema file in step with the task type: every required field is described', () => {
    const schema = JSON.parse(readFileSync(join(ROOT, 'tests/bench/task.schema.json'), 'utf8')) as { required: string[]; properties: Record<string, unknown> }
    for (const field of schema.required) expect(schema.properties).toHaveProperty(field)
  })
})
