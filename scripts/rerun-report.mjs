/**
 * Names the tests that failed and then passed on a rerun of the same commit (#1655). A rerun that turns a run green hides an unstable test: this makes the run
 * say it, in its summary and as a warning. The test jobs of `.github/workflows/test.yml` run it; opening the ticket stays a person's action.
 *
 *   node scripts/rerun-report.mjs <results> <earlier> <failed>
 *
 * results  the folder of the JSON reports Jest wrote in this attempt (`--json --outputFile`)
 * earlier  the folder of the lists the earlier attempts of this run left, one file each. It may be missing
 * failed   the file that lists the failed tests of this attempt, written when there is one
 *
 * What it says is not the verdict of the job. An attempt that was cut before Jest wrote its report leaves no list, and nothing can be said of it.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [results, earlier, failedFile] = process.argv.slice(2)
if (!failedFile) {
  console.error('Usage: node scripts/rerun-report.mjs <results> <earlier> <failed>')
  process.exit(2)
}
const { GITHUB_JOB: job = 'tests', GITHUB_RUN_ATTEMPT: attempt = '1', GITHUB_STEP_SUMMARY: summaryFile } = process.env

const jsonFiles = (directory) =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true })
        .filter((file) => file.endsWith('.json'))
        .sort()
        .map((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')))
    : []

/** Each test of a Jest report with its verdict, a skipped one left out. */
function verdictsOf({ name: fileName, status, assertionResults }) {
  const file = fileName.replace(/\\/g, '/').replace(/^.*\/(?=src\/__tests__\/)/, '')
  const tests = assertionResults.filter((test) => ['passed', 'failed'].includes(test.status)).map((test) => ({ file, name: test.fullName, failed: test.status === 'failed' }))
  // A file also fails when it could not run, or in a hook after its last test: no test says it
  return [...tests, { file, name: '(the file itself)', failed: status === 'failed' && !tests.some(({ failed }) => failed) }]
}

const keyOf = ({ file, name }) => `${file}\n${name}`
const verdicts = jsonFiles(results)
  .flatMap(({ testResults }) => testResults)
  .flatMap(verdictsOf)
// Two tests can have one name: it passed only when none of them failed
const failed = new Map(verdicts.filter((test) => test.failed).map(({ file, name }) => [keyOf({ file, name }), { file, name }]))
const passed = new Set(verdicts.map(keyOf).filter((key) => !failed.has(key)))

/** What failed in an earlier attempt and passed in this one, each with the attempts it failed in. */
const unstable = new Map()
for (const list of jsonFiles(earlier).sort((a, b) => a.attempt - b.attempt)) {
  for (const test of list.tests) {
    const key = keyOf(test)
    if (!passed.has(key)) continue
    if (!unstable.has(key)) unstable.set(key, { ...test, attempts: [] })
    unstable.get(key).attempts.push(list.attempt)
  }
}

/** A test name is free text: in the summary it is code, so nothing of it is read as Markdown, HTML or a mention. */
function asCode(text) {
  const line = text.replace(/\s+/g, ' ')
  const fence = '`'.repeat(Math.max(0, ...[...line.matchAll(/`+/g)].map(([run]) => run.length)) + 1)
  return `${fence} ${line} ${fence}`
}
/** And in a workflow command, one line. */
const asMessage = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

if (unstable.size === 0) console.log('No test that failed in an earlier attempt passed in this one.')
else {
  const tests = [...unstable.values()]
  const summary = [
    `### ${job}: ${tests.length === 1 ? '1 test' : `${tests.length} tests`} failed, then passed on a rerun of the same commit`,
    '',
    'The code did not change, so the test is unstable and its cause is still there: open a ticket for it, or add this run to the one it has.',
    '',
    ...tests.map(({ file, name, attempts }) => `- ${asCode(`${file} › ${name}`)}: failed in attempt ${attempts.join(', ')}, passed in attempt ${attempt}`),
    ''
  ].join('\n')
  if (summaryFile) appendFileSync(summaryFile, `${summary}\n`)
  for (const { file, name } of tests) console.log(`::warning title=Unstable test::${asMessage(`${file} › ${name} failed, then passed on a rerun of the same commit`)}`)
}

if (failed.size > 0) {
  mkdirSync(dirname(failedFile), { recursive: true })
  writeFileSync(failedFile, `${JSON.stringify({ attempt: Number(attempt), tests: [...failed.values()] }, null, 2)}\n`)
}
