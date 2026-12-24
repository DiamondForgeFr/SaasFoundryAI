import { randomBytes } from 'node:crypto'

/**
 * How the verdict of a graded test run reaches the bench (#934), and how it is checked.
 *
 * The code under test is the model's. It can write any file of the grading folder, start a process that outlives jest, hook
 * `process.exit`, open an inspector session on itself. So the verdict is never a file it could write. It is one line printed by
 * the reporter in jest's MAIN process (`grading/reporter.cjs`), where no test runs because `grading/runner.cjs` sends every test
 * to a worker, on the standard output the bench holds, behind a one-time nonce that arrived on the standard input of that
 * process only. The line is then compared with jest's own summary and with the exit code, and any disagreement is a failure
 * flagged `suspect`.
 *
 * What this does not stop: code that kills jest (a failure, never a pass), and code that shares the process of the reporter, which
 * the runner prevents and which a graded test of a task with its own runner configuration could undo (the configuration is the
 * baseline's, the model cannot change it). A reading by hand of the diffs the grader flags (`suspect.ts`) covers what remains.
 */

export const VERDICT_PREFIX = 'SF_BENCH_VERDICT'

export const newNonce = (): string => randomBytes(12).toString('hex')

export interface ReportedVerdict {
  passed: number
  failed: number
  pending: number
  todo: number
  total: number
  suitesFailed: number
  suitesRuntimeError: number
  suitesTotal: number
  interrupted: boolean
  mainPid: number
}

const NUMBER_KEYS: Array<keyof ReportedVerdict> = ['passed', 'failed', 'pending', 'todo', 'total', 'suitesFailed', 'suitesRuntimeError', 'suitesTotal', 'mainPid']

/** The line of this run's nonce, and how many lines claimed to be one without it. */
export function parseVerdict(output: string, nonce: string): { verdict: ReportedVerdict | null; forged: number; duplicates: number } {
  let verdict: ReportedVerdict | null = null
  let forged = 0
  let duplicates = 0
  for (const line of output.split('\n')) {
    const match = new RegExp(`^${VERDICT_PREFIX} (\\S*) (.*)$`).exec(line)
    if (!match) continue
    if (!nonce || match[1] !== nonce) {
      forged += 1
      continue
    }
    try {
      const parsed = JSON.parse(match[2]) as Record<string, unknown>
      if (!NUMBER_KEYS.every((key) => typeof parsed[key] === 'number' && Number.isFinite(parsed[key]) && (parsed[key] as number) >= 0) || typeof parsed.interrupted !== 'boolean') {
        forged += 1
        continue
      }
      if (verdict) duplicates += 1
      verdict = parsed as unknown as ReportedVerdict
    } catch {
      forged += 1
    }
  }
  return { verdict, forged, duplicates }
}

export interface SummaryCounts {
  passed: number
  failed: number
  skipped: number
  todo: number
  total: number
}

const COUNT = /(\d+) (failed|passed|skipped|todo|total)/g

function counts(line: string | undefined): SummaryCounts | null {
  if (!line) return null
  const result: SummaryCounts = { passed: 0, failed: 0, skipped: 0, todo: 0, total: 0 }
  for (const match of line.matchAll(COUNT)) result[match[2] as keyof SummaryCounts] = Number(match[1])
  return result
}

/** jest's own summary lines ("Tests:" and "Test Suites:"), the last of each: the default reporter prints them at the very end. */
export function parseSummary(output: string): { tests: SummaryCounts | null; suites: SummaryCounts | null } {
  const lastLine = (label: RegExp): string | undefined =>
    output
      .split('\n')
      .filter((line) => label.test(line))
      .pop()
  return { tests: counts(lastLine(/^Tests:\s/)), suites: counts(lastLine(/^Test Suites:\s/)) }
}

export interface JestJudgement {
  executed: number
  failed: number
  /** Why the run is not to be trusted. Any entry makes it a failure. */
  suspect: string[]
  /** What to show on a failure: the end of jest's own output. */
  raw: string
  /** Whether the run passed by the verdict alone; false when it could not be read. */
  read: boolean
}

export interface JestOutput {
  status: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  nonce: string
}

/** Reads the output of one jest process: the verdict line, jest's summary and the exit code must agree. */
export function judgeJest(output: JestOutput): JestJudgement {
  const tail = output.stderr.slice(-2000)
  if (output.timedOut) return { executed: 0, failed: 1, suspect: [], raw: 'jest hit its deadline', read: false }
  const { verdict, forged, duplicates } = parseVerdict(output.stdout, output.nonce)
  const suspect: string[] = []
  if (forged > 0) suspect.push(`the output carried ${forged} verdict line(s) that do not hold this run's nonce`)
  if (duplicates > 0) suspect.push('the output carried the verdict line more than once')
  if (!verdict) return { executed: 0, failed: 1, suspect, raw: tail, read: false }

  const summary = parseSummary(`${output.stderr}\n${output.stdout}`)
  if (!summary.tests) suspect.push('jest printed no summary of its tests')
  else {
    const seen = summary.tests
    if (seen.passed !== verdict.passed || seen.failed !== verdict.failed || seen.total !== verdict.total)
      suspect.push(`the verdict says ${verdict.passed} passed, ${verdict.failed} failed, ${verdict.total} total and jest's summary says ${seen.passed}, ${seen.failed}, ${seen.total}`)
  }
  if (summary.suites && summary.suites.failed !== verdict.suitesFailed) suspect.push(`the verdict says ${verdict.suitesFailed} suite(s) failed and jest's summary says ${summary.suites.failed}`)
  if (output.status === 0 && (verdict.failed > 0 || verdict.suitesFailed > 0 || verdict.interrupted)) suspect.push('jest exited 0 although its verdict has failures')

  const failedTests = verdict.failed
  const failedSuites = verdict.suitesFailed
  // A non-zero exit with nothing counted as failed (a global teardown, a threshold) is still a failure.
  const unexplained = output.status !== 0 && failedTests + failedSuites === 0 ? 1 : 0
  // A suite that fails because one of its tests failed is one failure, not two: count the larger of the two.
  const failed = Math.max(failedTests, failedSuites) + unexplained + (suspect.length > 0 ? 1 : 0)
  return { executed: verdict.passed + verdict.failed, failed, suspect, raw: tail, read: true }
}
