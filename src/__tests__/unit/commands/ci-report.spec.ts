import chalk from 'chalk'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CiPlacementError } from '../../../ci/placement-record'
import { EXECUTOR_JOURNAL_FILE } from '../../../ci/usage-read'
import { COMMITMENT_CHECK_STEP, COMMITMENT_GATE_JOB, COMMITMENT_REFUSE_STEP } from '../../../ci/usage-report'
import { readUsageReport, usageReportCommand, type UsageReportDeps } from '../../../ci/usage-run'
import { CANARY, canaryJournal } from '../../helpers/executor-canary'
import { fakeForge, ghError, job, type FakeRun } from '../../helpers/fake-forge'
import { MACHINES_CI, reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1424 (FR-CIP-009, AC-1 and AC-2) — `sf ci report` from the checkout to the printed report, with a forge of the spec's own and a journal in the Git
// directory of a sandbox. The command reads and writes nothing in the project; it sets exit code 1 only when the forge could not be read at all.

const NOW = new Date('2026-12-22T14:03:00Z')

const RUNS: FakeRun[] = [
  {
    id: 1,
    created_at: '2026-12-03T09:59:00Z',
    jobs: [
      job(11, '2026-12-03T10:00:00Z', '2026-12-03T14:00:00Z', { labels: ['self-hosted', 'mac-mini'] }),
      job(12, '2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { labels: ['self-hosted', 'builder'] }),
      job(13, '2026-12-03T10:00:00Z', '2026-12-03T10:30:00Z', { labels: ['ubuntu-latest'] })
    ]
  }
]

describe('sf ci report', () => {
  let sandbox: ReportSandbox
  let printed: string[]
  let level: typeof chalk.level
  let restoreGitEnv: () => void

  beforeAll(() => {
    level = chalk.level
    chalk.level = 0
    restoreGitEnv = withoutGitEnv()
  })
  afterAll(() => {
    chalk.level = level
    restoreGitEnv()
  })
  beforeEach(() => {
    sandbox = reportSandbox(MACHINES_CI)
    printed = []
    process.exitCode = undefined
  })
  afterEach(() => {
    sandbox.cleanup()
    process.exitCode = undefined
  })

  const deps = (forge: { gh: UsageReportDeps['gh'] }, extra: UsageReportDeps = {}): UsageReportDeps => ({ gh: forge.gh, now: () => NOW, out: (text) => printed.push(text), ...extra })
  const journal = (...lines: string[]) => {
    mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
    writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), `${lines.join('\n')}\n`)
  }
  const event = (extra: Record<string, unknown>) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })

  describe('without an executor (AC-1)', () => {
    it('gives the hours each machine ran from the forge, and exits 0', async () => {
      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed).toHaveLength(1)
      expect(printed[0]).toContain('  mac-mini  4 h over 1 job')
      expect(printed[0]).toContain('  builder   1 h over 1 job')
      expect(printed[0]).toContain('GitHub-hosted runners (no machine you lend): 30 min over 1 job')
      expect(process.exitCode).toBeUndefined()
    })

    it('says the executor measurements are unavailable and the jobs the commitment held back too, until something can say them', async () => {
      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed[0]).toContain('Executor measurements (breaches, suspensions, protected-site incidents): unavailable, no executor has recorded anything in this clone')
      expect(printed[0]).toContain('Jobs held back by the commitment of a machine: unavailable, no job that ran on a lent machine carries the commitment gate')
    })

    it('lists the jobs the commitment held back once a job of a lent machine carries the gate, and counts none of their time', async () => {
      const steps = [
        { name: COMMITMENT_CHECK_STEP, conclusion: 'success' },
        { name: COMMITMENT_REFUSE_STEP, conclusion: 'failure' }
      ]
      const runs: FakeRun[] = [
        {
          id: 2,
          created_at: '2026-12-04T01:00:00Z',
          jobs: [job(21, '2026-12-04T01:00:00Z', '2026-12-04T01:00:08Z', { labels: ['self-hosted', 'mac-mini'], name: COMMITMENT_GATE_JOB, conclusion: 'failure', steps })]
        }
      ]

      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(runs)))

      expect(printed[0]).toContain(`Jobs held back by the commitment of a machine (${COMMITMENT_GATE_JOB}): 1`)
      expect(printed[0]).toContain(`  2026-12-04 01:00Z  mac-mini  ${COMMITMENT_GATE_JOB} (run 2)`)
      expect(printed[0]).toContain('  mac-mini  0 s over 0 jobs')
    })

    it('reads the month it is given, and the current month to date when it is not given one', async () => {
      const november = fakeForge([{ id: 3, created_at: '2026-11-10T10:00:00Z', jobs: [job(31, '2026-11-10T10:00:00Z', '2026-11-10T12:00:00Z', { labels: ['self-hosted', 'mac-mini'] })] }, ...RUNS])

      await usageReportCommand(sandbox.root, { month: '2026-11' }, deps(november))
      expect(printed[0]).toContain('CI usage per machine, 2026-11 (2026-11-01 to 2026-11-30, UTC)')
      expect(printed[0]).toContain('  mac-mini  2 h over 1 job')

      printed.length = 0
      await usageReportCommand(sandbox.root, {}, deps(november))
      expect(printed[0]).toContain('CI usage per machine, 2026-12 (2026-12-01 to 2026-12-31, UTC, month to date')
      expect(printed[0]).toContain('  mac-mini  4 h over 1 job')
    })

    it('prints the versioned report with --json', async () => {
      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(fakeForge(RUNS)))

      const report = JSON.parse(printed[0])
      expect(report.reportVersion).toBe(1)
      expect(report.period.month).toBe('2026-12')
      expect(report.machines.map((machine: { label: string; hours: number }) => [machine.label, machine.hours])).toEqual([
        ['mac-mini', 4],
        ['builder', 1]
      ])
      expect(report.githubHosted).toEqual({ jobs: 1, seconds: 1800, hours: 0.5 })
      expect(report.executor).toMatchObject({ available: false, totals: null })
      expect(report.skipped.available).toBe(false)
    })

    it('writes nothing in the project, and nothing on GitHub: it only lists runs and jobs', async () => {
      const forge = fakeForge(RUNS)
      await usageReportCommand(sandbox.root, { month: true }, deps(forge))

      expect(forge.calls.every((call) => /^repos\/example\/project\/actions\/runs(\?|\/\d+\/jobs\?)/.test(call))).toBe(true)
    })
  })

  describe('with an executor (AC-2)', () => {
    /** The same project, where `mac-mini` lists the site `blog` among those it protects: a site is shown only under the label its machine declares. */
    const protectBlog = () => {
      const [mac, builder] = MACHINES_CI.resources.machines
      const ci = { resources: { ...MACHINES_CI.resources, machines: [{ ...mac, commitment: { ...mac.commitment, protect: [{ label: 'blog', maxResponseMs: 800 }] } }, builder] } }
      writeFileSync(join(sandbox.root, '.saasfoundry.json'), `${JSON.stringify({ version: '1.0.0', structure: 'cli', projectName: 'external', manifestVersion: 5, ci }, null, 2)}\n`)
    }

    it('adds its breaches, suspensions and protected-site incidents, read from the journal in the Git directory', async () => {
      protectBlog()
      journal(event({ commitment: 'maxCores' }), event({ type: 'suspension' }), event({ type: 'incident', site: 'blog' }), event({ type: 'incident', site: 'blog', at: '2026-12-03T03:14:00Z' }))

      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed[0]).toContain('executor: 1 breach (maxCores 1), 1 suspension, 2 protected-site incidents (blog 2)')
      expect(printed[0]).toContain('executor: 0 breaches, 0 suspensions, no protected site crossed its threshold')
      expect(printed[0]).toContain('Executor measurements: 1 breach, 1 suspension, 2 protected-site incidents in all.')
    })

    it('prints nothing of what the journal says as it says it: a canary in every field of every line appears nowhere, in the text or in the JSON (M2)', async () => {
      mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
      writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), canaryJournal())

      for (const json of [false, true]) {
        printed.length = 0
        await usageReportCommand(sandbox.root, { month: true, json }, deps(fakeForge(RUNS)))
        expect(printed).toHaveLength(1)
        expect(printed[0]).not.toContain(CANARY)
        // the report still counts what it can: the three events of a machine the project declares
        expect(printed[0]).toContain(json ? '"breaches": 1' : '1 breach')
      }
    })

    it('counts a line that repeats an earlier one exactly once, and withholds a site that the machine does not list, saying both', async () => {
      journal(event({ type: 'incident', site: 'blog' }), event({ type: 'incident', site: 'blog' }))

      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed[0]).toContain('1 protected-site incident ((withheld) 1)')
      expect(printed[0]).toContain('1 line(s) repeat an earlier line of the journal exactly and were counted once')
      expect(printed[0]).toContain('1 event(s) carry a site that the machine does not list in commitment.protect: it is shown as (withheld)')
    })

    it('puts them in the JSON, beside the hours of the forge', async () => {
      journal(event({ commitment: 'window' }))

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(fakeForge(RUNS)))

      const report = JSON.parse(printed[0])
      expect(report.machines[0]).toMatchObject({ label: 'mac-mini', hours: 4, executor: { breaches: 1, byCommitment: { window: 1 } } })
      expect(report.executor).toMatchObject({ available: true, totals: { breaches: 1, suspensions: 0, incidents: 0 } })
    })

    it('is measured and zero, and not unavailable, when the journal is there and empty', async () => {
      journal()

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(fakeForge(RUNS)))

      expect(JSON.parse(printed[0]).executor).toMatchObject({ available: true, totals: { breaches: 0, suspensions: 0, incidents: 0 } })
    })

    it('reads a journal given to it, wherever it is', async () => {
      const elsewhere = join(sandbox.root, 'elsewhere.jsonl')
      writeFileSync(elsewhere, `${event({ commitment: 'load' })}\n`)

      const report = await readUsageReport(sandbox.root, { month: true }, deps(fakeForge(RUNS), { journal: elsewhere }))

      expect(report.executor).toMatchObject({ available: true, totals: { breaches: 1 } })
    })

    it('counts what an executor measured in the month it reads, and no other', async () => {
      journal(event({ at: '2026-11-30T23:59:59Z' }), event({ at: '2026-12-01T00:00:00Z' }), event({ at: '2027-01-01T00:00:00Z' }))

      const report = await readUsageReport(sandbox.root, { month: '2026-12' }, deps(fakeForge(RUNS)))

      expect(report.executor.totals).toEqual({ breaches: 1, suspensions: 0, incidents: 0 })
    })

    it('still gives the measurements when the forge cannot be read, with no hours', async () => {
      journal(event({}))

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps({ gh: async () => Promise.reject(ghError('gh: Bad credentials (HTTP 401)')) }))

      const report = JSON.parse(printed[0])
      expect(report.forge).toMatchObject({ available: false, reason: 'gh is not signed in to GitHub (HTTP 401)' })
      expect(report.machines[0]).toMatchObject({ hours: null, executor: { breaches: 1 } })
      expect(process.exitCode).toBe(1)
    })
  })

  describe('a forge that cannot be read, or not all of it', () => {
    it('prints no hours and exits 1 when not one call worked: a script that reads the JSON sees available false, never zero', async () => {
      await usageReportCommand(sandbox.root, { month: true, json: true }, deps({ gh: async () => Promise.reject(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })) }))

      const report = JSON.parse(printed[0])
      expect(report.forge).toMatchObject({ available: false, reason: 'gh is not installed' })
      expect(report.machines.map((machine: { hours: unknown }) => machine.hours)).toEqual([null, null])
      expect(process.exitCode).toBe(1)
    })

    it('says so in the text, and gives no hours', async () => {
      await usageReportCommand(sandbox.root, { month: true }, deps({ gh: async () => Promise.reject(ghError('gh: Not Found (HTTP 404)')) }))

      expect(printed[0]).toContain('The forge could not be read (GitHub does not know the repository, or gh has no access to it (HTTP 404)): no hours are given, and that is not zero hours.')
      expect(printed[0]).toContain('  mac-mini  unavailable')
      expect(process.exitCode).toBe(1)
    })

    it('is unavailable when the push remote is not a GitHub repository, and asks GitHub nothing', async () => {
      sandbox.cleanup()
      sandbox = reportSandbox(MACHINES_CI, 'git@git.example.test:team/project.git')
      const forge = fakeForge(RUNS)

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(forge))

      expect(JSON.parse(printed[0]).forge).toMatchObject({ available: false, reason: 'the push remote of this clone is not a GitHub repository' })
      expect(forge.calls).toEqual([])
      expect(process.exitCode).toBe(1)
    })

    it('is unavailable when the clone has no remote at all', async () => {
      sandbox.cleanup()
      sandbox = reportSandbox(MACHINES_CI, null)

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(fakeForge(RUNS)))

      expect(JSON.parse(printed[0]).forge.available).toBe(false)
    })

    it('exits 0 and says the report is partial when only some of the runs could be read', async () => {
      const forge = fakeForge(RUNS, { fail: (path) => (path.endsWith('/jobs') ? ghError('gh: Server Error (HTTP 500)') : undefined) })

      await usageReportCommand(sandbox.root, { month: true }, deps(forge))

      expect(printed[0]).toContain('PARTIAL: what follows is a lower bound, because')
      expect(printed[0]).toContain('  - the jobs of 1 run(s) could not be read (GitHub answered HTTP 500)')
      expect(process.exitCode).toBeUndefined()
    })

    it('says partial in the JSON too', async () => {
      const forge = fakeForge(RUNS, { fail: (path) => (path.endsWith('/jobs') ? ghError('gh: Server Error (HTTP 500)') : undefined) })

      await usageReportCommand(sandbox.root, { month: true, json: true }, deps(forge))

      expect(JSON.parse(printed[0])).toMatchObject({ partial: true, forge: { available: true, partial: true } })
    })
  })

  describe('what it refuses', () => {
    it('refuses a value that is not a month, before it asks anything', async () => {
      const forge = fakeForge(RUNS)
      await expect(usageReportCommand(sandbox.root, { month: 'next' }, deps(forge))).rejects.toThrow('--month takes a month as YYYY-MM')
      expect(forge.calls).toEqual([])
    })

    it('refuses a month that has not started', async () => {
      await expect(usageReportCommand(sandbox.root, { month: '2027-02' }, deps(fakeForge(RUNS)))).rejects.toThrow(CiPlacementError)
    })

    it('stops when the manifest cannot be read, and does not report from nothing', async () => {
      writeFileSync(join(sandbox.root, '.saasfoundry.json'), '{ not json')
      await expect(usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))).rejects.toThrow('.saasfoundry.json is not valid JSON')
    })
  })

  describe('a project that lends no machine', () => {
    it('says so, and gives the hours GitHub ran', async () => {
      sandbox.cleanup()
      sandbox = reportSandbox(undefined)

      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed[0]).toContain('Machines: none is lent to the CI (ci.resources.machines declares none).')
      expect(printed[0]).toContain('GitHub-hosted runners (no machine you lend): 30 min over 1 job')
      expect(printed[0]).toContain('Self-hosted runners that no declared machine claims: 5 h over 2 jobs')
    })
  })

  describe('a block of ci.resources that does not hold', () => {
    it('warns that a machine may be missing, and still reports the others', async () => {
      sandbox.cleanup()
      sandbox = reportSandbox({
        resources: {
          machines: [
            { label: 'mac-mini', platform: 'macos', trusted: true },
            { label: 'not a label', platform: 'macos', trusted: true }
          ]
        }
      })

      await usageReportCommand(sandbox.root, { month: true }, deps(fakeForge(RUNS)))

      expect(printed[0]).toContain('  mac-mini  4 h over 1 job')
      expect(printed[0]).toContain('ci.resources has 1 issue(s), so a machine may be missing from this report (sf ci resources list says which):')
    })
  })
})
