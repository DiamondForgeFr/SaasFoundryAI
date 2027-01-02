import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { spawnSync } from '../../helpers/bounded-child'

const SCRIPT = resolve(__dirname, '../../../../scripts/rerun-report.mjs')

// The Coverage job of run 53113906955, v1.6.0: two tests failed in attempt 1 and passed in attempt 2, on the same commit
const CTRL_C = {
  file: 'src/__tests__/integration/commands/workflow.use-jira-create.spec.ts',
  name: 'Ctrl-C on a real terminal while Jira creates the project: its answer is awaited, and the project is named and left'
}
const PORT = { file: 'src/__tests__/unit/runners/terminal.runner.spec.ts', name: 'openTerminal — a tab that opened is not a command that ran returns true once the port answers' }
const QUIET = { file: PORT.file, name: 'openTerminal says nothing' }

type Named = { file: string; name: string }
type Status = 'passed' | 'failed' | 'pending'
/** The part of a Jest JSON report that is read. */
const reportOf = (...tests: [Named, Status][]) => ({
  testResults: [...new Set(tests.map(([{ file }]) => file))].map((file) => {
    const mine = tests.filter(([test]) => test.file === file)
    return {
      name: `/home/runner/work/SaasFoundryAI/SaasFoundryAI/${file}`,
      status: mine.some(([, status]) => status === 'failed') ? 'failed' : 'passed',
      assertionResults: mine.map(([{ name }, status]) => ({ fullName: name, status }))
    }
  })
})

// #1655 — a rerun never hides a failure: the run names the test that failed and then passed
describe('the tests that pass on a rerun', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-rerun-report-'))
    mkdirSync(join(dir, 'earlier'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** One attempt of the job: its reports in, its output, its summary and its list of failed tests out. The list stays for the attempts that follow. */
  const attempt = (number: number, ...reports: object[]) => {
    const [results, summary, list] = [join(dir, `results-${number}`), join(dir, `summary-${number}`), join(dir, 'earlier', `failed-${number}.json`)]
    mkdirSync(results)
    reports.forEach((report, index) => writeFileSync(join(results, `${index}.json`), JSON.stringify(report)))
    const env = { PATH: process.env.PATH, GITHUB_JOB: 'unit', GITHUB_RUN_ATTEMPT: String(number), GITHUB_STEP_SUMMARY: summary }
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, results, join(dir, 'earlier'), list], { encoding: 'utf8', env })
    const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '')
    return { status, stdout, stderr, summary: read(summary), failed: read(list) === '' ? null : (JSON.parse(read(list)) as unknown) }
  }

  it('are named in the summary and as warnings, with the attempt they failed in', () => {
    const first = attempt(1, reportOf([CTRL_C, 'failed']), reportOf([PORT, 'failed'], [QUIET, 'passed']))
    expect(first).toMatchObject({ status: 0, stderr: '', summary: '', failed: { attempt: 1, tests: [CTRL_C, PORT] } })

    const second = attempt(2, reportOf([CTRL_C, 'passed']), reportOf([PORT, 'passed'], [QUIET, 'passed']))
    expect(second).toMatchObject({ status: 0, stderr: '', failed: null })
    expect(second.summary).toContain('### unit: 2 tests failed, then passed on a rerun of the same commit')
    for (const { file, name } of [CTRL_C, PORT]) {
      expect(second.summary).toContain(`- \` ${file} › ${name} \`: failed in attempt 1, passed in attempt 2\n`)
      expect(second.stdout).toContain(`::warning title=Unstable test::${file} › ${name} failed, then passed on a rerun of the same commit\n`)
    }
    expect(second.summary).not.toContain(QUIET.name)
  })

  it('are named too when another test still fails, which is not', () => {
    attempt(1, reportOf([CTRL_C, 'failed'], [PORT, 'failed']))
    const second = attempt(2, reportOf([CTRL_C, 'failed'], [PORT, 'passed']))
    expect(second.summary).toContain('### unit: 1 test failed')
    expect(second.summary).toContain(PORT.name)
    expect(second.summary).not.toContain(CTRL_C.name)
    expect(second.failed).toEqual({ attempt: 2, tests: [CTRL_C] })

    const third = attempt(3, reportOf([CTRL_C, 'passed'], [PORT, 'passed']))
    expect(third.summary).toContain(`${CTRL_C.name} \`: failed in attempt 1, 2, passed in attempt 3`)
  })

  it('are not invented: a first attempt, a test that is skipped or gone, and one of two tests of the same name', () => {
    expect(attempt(1, reportOf([PORT, 'passed']))).toMatchObject({ status: 0, summary: '', failed: null })
    attempt(2, reportOf([PORT, 'failed'], [CTRL_C, 'failed'], [QUIET, 'failed']))
    const third = attempt(3, reportOf([PORT, 'pending'], [QUIET, 'passed'], [QUIET, 'failed']))
    expect(third).toMatchObject({ status: 0, summary: '', stdout: 'No test that failed in an earlier attempt passed in this one.\n' })
  })

  it('include a file that could not run, which has no test to name', () => {
    const broken = { testResults: [{ name: `/work/${PORT.file}`, status: 'failed', assertionResults: [] }] }
    expect(attempt(1, broken).failed).toEqual({ attempt: 1, tests: [{ file: PORT.file, name: '(the file itself)' }] })
    expect(attempt(2, reportOf([PORT, 'passed'])).summary).toContain(`${PORT.file} › (the file itself)`)
  })

  it('have names that nothing reads as Markdown, as a mention or as a second command', () => {
    const hostile = { file: PORT.file, name: 'says ``x`` to @someone\n::error::100% <b>' }
    attempt(1, reportOf([hostile, 'failed']))
    const { summary, stdout } = attempt(2, reportOf([hostile, 'passed']))
    expect(summary).toContain(`- \`\`\` ${PORT.file} › says \`\`x\`\` to @someone ::error::100% <b> \`\`\`: failed`)
    expect(stdout.trimEnd().split('\n')).toHaveLength(1)
    expect(stdout).toContain('%0A::error::100%25 <b>')
  })

  it('cannot be told without the three paths', () => {
    expect(spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' })).toMatchObject({ status: 2, stderr: 'Usage: node scripts/rerun-report.mjs <results> <earlier> <failed>\n' })
  })
})
