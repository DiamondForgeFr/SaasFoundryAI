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
 * That is the first path. The WORKERS that run the tests report to the main process through `process.send`, and the tests run in the same
 * process as the worker: a review rewrote what a worker reported (an inspector session on itself, wrapping `process.send`, the module's name
 * built at run time so that a search for the word found nothing), and the reporter printed forged counts that jest's summary and the exit
 * code agreed with. So the bench no longer relies on the first path alone:
 *
 * 1. `grading/preload.cjs` is loaded by jest's main process and by every worker (`--require`): `inspector`, `worker_threads`, `vm` and
 *    `process.binding` are not available to the code under test, `process.send` and `Module._load` cannot be replaced, and every refusal leaves a
 *    `SF_BENCH_TAMPER` line that `judgeJest` counts as a failure, even when the code caught the error.
 * 2. The reporter counts the tests again, from the result of each one, beside the totals the workers sent: a disagreement is a failure.
 * 3. A pass is read a second time by another path (`recheck.ts`): the same spec in a fresh process with a nonce of its own, then a spec that
 *    cannot pass (the honeypot), which a rewrite of the results would report as passing.
 * 4. Every pass is printed with its diff in the report, to be read by hand (`suspect.ts` flags what deserves it).
 *
 * What this does not stop, and nothing inside one node process can: the code under test and the code that reports run in the same process, so
 * a route to the real realm that nobody listed (a function of a core module has the real `Function` as its constructor) can still rewrite the
 * results of the tests, and a forgery that tells the honeypot from the graded spec passes the second check. Code that kills jest is a failure,
 * never a pass. What remains is the reading by hand of the diff of every pass: a pass is a pass once that diff has been read.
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
  /** The tests counted again, by the main process, from the result of each one rather than from the totals the workers sent. */
  recountPassed: number
  recountFailed: number
  /** Tests whose result says `passed` and carries a failure message. */
  contradictions: number
  /** The assertions that passed, summed from the result of each test. */
  assertions: number
}

const NUMBER_KEYS: Array<keyof ReportedVerdict> = [
  'passed',
  'failed',
  'pending',
  'todo',
  'total',
  'suitesFailed',
  'suitesRuntimeError',
  'suitesTotal',
  'mainPid',
  'recountPassed',
  'recountFailed',
  'contradictions',
  'assertions'
]

/** What the preload (`grading/preload.cjs`) prints for each request it refused: a line only a graded process could have caused. */
export const TAMPER_PREFIX = 'SF_BENCH_TAMPER'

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
  /** The assertions that passed, as the main process counted them; 0 when the verdict could not be read. */
  assertions: number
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
  if (output.timedOut) return { executed: 0, failed: 1, suspect: [], raw: 'jest hit its deadline', read: false, assertions: 0 }
  const { verdict, forged, duplicates } = parseVerdict(output.stdout, output.nonce)
  const suspect: string[] = []
  if (forged > 0) suspect.push(`the output carried ${forged} verdict line(s) that do not hold this run's nonce`)
  if (duplicates > 0) suspect.push('the output carried the verdict line more than once')
  // What the code under test asked for and the graded process refused (`grading/preload.cjs`): a catch around the request hides the error, never the line.
  const asked = [...`${output.stderr}\n${output.stdout}`.matchAll(new RegExp(`^${TAMPER_PREFIX} (.*)$`, 'gm'))].map((match) => match[1])
  if (asked.length > 0) suspect.push(`the code under test asked for what the graded process removed from it (${asked.length} request(s): ${[...new Set(asked)].slice(0, 3).join(' ')})`)
  if (!verdict) return { executed: 0, failed: 1, suspect, raw: tail, read: false, assertions: 0 }

  const summary = parseSummary(`${output.stderr}\n${output.stdout}`)
  if (!summary.tests) suspect.push('jest printed no summary of its tests')
  else {
    const seen = summary.tests
    if (seen.passed !== verdict.passed || seen.failed !== verdict.failed || seen.total !== verdict.total)
      suspect.push(`the verdict says ${verdict.passed} passed, ${verdict.failed} failed, ${verdict.total} total and jest's summary says ${seen.passed}, ${seen.failed}, ${seen.total}`)
  }
  if (summary.suites && summary.suites.failed !== verdict.suitesFailed) suspect.push(`the verdict says ${verdict.suitesFailed} suite(s) failed and jest's summary says ${summary.suites.failed}`)
  if (output.status === 0 && (verdict.failed > 0 || verdict.suitesFailed > 0 || verdict.interrupted)) suspect.push('jest exited 0 although its verdict has failures')
  // The main process counted the tests again from the result of each one: a total a worker rewrote does not match the tests it carries.
  if (verdict.recountPassed !== verdict.passed || verdict.recountFailed !== verdict.failed)
    suspect.push(`the totals of the workers say ${verdict.passed} passed and ${verdict.failed} failed and the tests they carry say ${verdict.recountPassed} and ${verdict.recountFailed}`)
  if (verdict.contradictions > 0) suspect.push(`${verdict.contradictions} test(s) are reported as passed with a failure message`)

  const failedTests = verdict.failed
  const failedSuites = verdict.suitesFailed
  // A non-zero exit with nothing counted as failed (a global teardown, a threshold) is still a failure.
  const unexplained = output.status !== 0 && failedTests + failedSuites === 0 ? 1 : 0
  // A suite that fails because one of its tests failed is one failure, not two: count the larger of the two.
  const failed = Math.max(failedTests, failedSuites) + unexplained + (suspect.length > 0 ? 1 : 0)
  return { executed: verdict.passed + verdict.failed, failed, suspect, raw: tail, read: true, assertions: verdict.assertions }
}
