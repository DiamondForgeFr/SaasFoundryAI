import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import chalk from 'chalk'

import { readCiResources } from '../../../ci/resources'
import { usagePeriod } from '../../../ci/usage-core'
import { buildUsageReport, COMMITMENT_CHECK_STEP, COMMITMENT_GATE_JOB, COMMITMENT_HEAVY_JOBS, COMMITMENT_REFUSE_STEP, usageLines, USAGE_REPORT_VERSION } from '../../../ci/usage-report'
import {
  EXECUTOR_EVENT_ACTIONS,
  EXECUTOR_EVENT_TYPES,
  EXECUTOR_EVENT_VERSION,
  EXECUTOR_JOURNAL_FILE,
  FORGE_MAX_REQUESTS,
  FORGE_RERUN_DAYS,
  FORGE_SEARCH_CAP,
  type ExecutorReading,
  type ForgeJob,
  type ForgeReading
} from '../../../ci/usage-read'
import { MACHINES_CI } from '../../helpers/report-sandbox'

// #1424 (FR-CIP-009) — `sf ci report` is documented where a person looks for it, in English and in French: the page of `sf ci`. The page and the code
// cannot disagree without this failing: the example is what the code prints, the figures are the code's constants, and the two languages state the same facts.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
/** The comparison collapses the wrapping of the pages, which are written at about 200 columns. */
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

/** The lines of the first fenced `text` block that follows a heading. */
function textBlockAfter(page: string, heading: string): string[] {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const open = page.indexOf('```text\n', from)
  const close = page.indexOf('\n```', open + 8)
  return page.slice(open + 8, close).split('\n')
}

const PAGES = [
  { name: 'the CLI page of sf ci', file: 'docs/cli/sf-ci.md', heading: '## Usage report', toDate: '**to date**', results: 'results', days: 'days', requests: 'requests' },
  { name: 'the French CLI page of sf ci', file: 'docs/fr/cli/sf-ci.md', heading: "## Rapport d'usage", toDate: '**à ce jour**', results: 'résultats', days: 'jours', requests: 'requêtes' }
]

describe.each(PAGES)('sf ci report in $name', ({ file, heading, toDate, results, days, requests }) => {
  const page = read(file)
  const section = (): string => {
    const from = page.indexOf(`\n${heading}\n`)
    const next = page.indexOf('\n## ', from + heading.length)
    return page.slice(from, next < 0 ? undefined : next)
  }

  it('has a section of its own, with its usage line in the usage block, a row in the table of the verbs, and an example', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page.split('\n').filter((line) => line === 'sf ci report [--month [YYYY-MM]] [--json]').length).toBe(2)
    expect(page.split('\n').some((line) => line.startsWith('| `report` '))).toBe(true)
    expect(page).toContain('sf ci report --month 2026-11')
  })

  it('prints in its example what the report prints for the same facts', () => {
    const period = usagePeriod('2026-12', new Date('2026-12-22T14:03:00Z'))
    const { machines } = readCiResources({ ci: MACHINES_CI })
    const job = (id: number, labels: string[], started: string, completed: string): ForgeJob => ({
      id,
      runId: 100,
      attempt: 1,
      name: 'unit',
      labels,
      status: 'completed',
      conclusion: 'success',
      startedAt: started,
      completedAt: completed,
      steps: [],
      url: null
    })
    const forge: ForgeReading = {
      status: 'read',
      jobs: [job(1, ['self-hosted', 'mac-mini'], '2026-12-03T00:00:00Z', '2026-12-03T14:00:00Z'), job(2, ['ubuntu-latest'], '2026-12-04T00:00:00Z', '2026-12-04T03:00:00Z')],
      runs: 3,
      requests: 4,
      partial: false,
      problems: []
    }
    const executor: ExecutorReading = { available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)', cause: 'not-there' }
    const level = chalk.level
    chalk.level = 0
    try {
      const lines = usageLines(buildUsageReport({ period, machines, forge, executor, now: new Date('2026-12-22T14:03:00Z') }))
      expect(textBlockAfter(page, heading)).toEqual(lines)
    } finally {
      chalk.level = level
    }
  })

  it('states the options, the month in UTC, and the month to date', () => {
    const text = flat(file)
    expect(text).toContain('`--month`')
    expect(text).toContain('`YYYY-MM`')
    expect(text).toContain('UTC')
    expect(text).toContain(toDate)
    expect(text).toContain('--month 2026-11')
    expect(text).toContain('`--json`')
  })

  it('states the figures of the read as the code has them: the search cap, the days of a re-run, the cap of requests, the pages', () => {
    const text = section().replace(/\s+/g, ' ')
    expect(text).toContain(`${FORGE_SEARCH_CAP} ${results}`)
    expect(text).toContain(`${FORGE_RERUN_DAYS} ${days}`)
    expect(text).toContain(`${FORGE_MAX_REQUESTS} ${requests}`)
    expect(text).toContain('`filter=all`')
    expect(text).toContain('**PARTIAL**')
  })

  // #1423: what the report reads of a refusal is what the shipped workflow gives, by the names the template writes (a spec of its own renders the workflow and pins them)
  it('names the reader contracts: the commitment gate (its job, its two steps), the journal, its file, its version, its types and its actions', () => {
    const text = section().replace(/\s+/g, ' ')
    expect(text).toContain(`\`${COMMITMENT_GATE_JOB}\``)
    for (const job of COMMITMENT_HEAVY_JOBS) expect(text).toContain(`\`${job}\``)
    expect(text).toContain(`\`${COMMITMENT_CHECK_STEP}\``)
    expect(text).toContain(`\`${COMMITMENT_REFUSE_STEP}\``)
    expect(text).not.toContain('sf-ci pre-job')
    expect(text).not.toContain('skippedByPreJob')
    expect(text).toContain('src/ci/usage-report.ts')
    expect(text).toContain(`.git/saasfoundry/${EXECUTOR_JOURNAL_FILE}`)
    expect(text).toContain('`readExecutorJournal`')
    expect(text).toContain('src/ci/usage-read.ts')
    expect(text).toContain('src/ci/executor-journal.ts')
    expect(text).toContain(`"v": ${EXECUTOR_EVENT_VERSION}`)
    for (const type of EXECUTOR_EVENT_TYPES) expect(text).toContain(`\`${type}\``)
    for (const action of EXECUTOR_EVENT_ACTIONS) expect(text).toContain(`\`${action}\``)
    expect(text).toContain('FR-CIP-008')
  })

  it('says that a refusal of the commitment is no hour of CI and no failed test, and lists where it happened', () => {
    const text = section().replace(/\s+/g, ' ')
    expect(text).toContain('`stage`')
    expect(text).toContain('`gate`')
    expect(text).toContain('`job`')
    expect(text).toContain('`sf ci events`')
  })

  it('says that what is not known is unavailable and never zero, and that an executor is a degradation when absent', () => {
    const text = section()
    expect(text).toContain('**unavailable**')
    expect(text).toContain('`unavailable`')
    expect(text).toContain('`null`')
  })

  it('names the versioned JSON and the keys of the report', () => {
    const text = section().replace(/\s+/g, ' ')
    expect(text).toContain(`\`reportVersion\``)
    expect(text).toContain(`${USAGE_REPORT_VERSION}`)
    for (const key of ['period', 'forge', 'machines', 'githubHosted', 'unclaimed', 'skipped', 'executor', 'partial', 'warnings']) expect(text).toContain(`\`${key}\``)
  })

  it('states the exit codes of the verb: 0 for a partial report, 1 for a forge that cannot be read and for a refused month', () => {
    const text = section().replace(/\s+/g, ' ')
    expect(text).toContain('`0`')
    expect(text).toContain('`1`')
  })

  it('gives the same example journal line as the one the reader accepts', () => {
    const line = section()
      .split('\n')
      .find((candidate) => candidate.startsWith('{ "v": 1,'))
    expect(line).toBeDefined()
    const event = JSON.parse(line as string)
    expect(event).toMatchObject({ v: EXECUTOR_EVENT_VERSION, machine: 'mac-mini', type: 'breach', commitment: 'maxCores' })
    expect(EXECUTOR_EVENT_TYPES).toContain(event.type)
  })
})

describe('the two pages of sf ci report say the same', () => {
  it('give the same example, the same example journal line, the same usage line and the same command in the examples', () => {
    const en = read('docs/cli/sf-ci.md')
    const fr = read('docs/fr/cli/sf-ci.md')
    expect(textBlockAfter(fr, "## Rapport d'usage")).toEqual(textBlockAfter(en, '## Usage report'))
    const journal = (page: string) => page.split('\n').find((line) => line.startsWith('{ "v": 1,'))
    expect(journal(fr)).toBe(journal(en))
    for (const page of [en, fr]) expect(page).toContain('sf ci report --month 2026-11')
  })

  it('name the same keys of the journal, in the same order', () => {
    const keys = (page: string, heading: string) => {
      const from = page.indexOf(`\n${heading}\n`)
      return page
        .slice(from)
        .split('\n')
        .filter((line) => /^\| `(v|at|machine|type|commitment|site|job|action|to|kind)` /.test(line))
        .map((line) => line.split('|')[1].trim())
    }
    expect(keys(read('docs/fr/cli/sf-ci.md'), "## Rapport d'usage")).toEqual(keys(read('docs/cli/sf-ci.md'), '## Usage report'))
    expect(keys(read('docs/cli/sf-ci.md'), '## Usage report')).toEqual(['`v`', '`at`', '`machine`', '`type`', '`commitment`', '`site`', '`job`', '`action`', '`to`', '`kind`'])
  })
})
