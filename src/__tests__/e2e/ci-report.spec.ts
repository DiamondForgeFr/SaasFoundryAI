import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { EXECUTOR_JOURNAL_FILE } from '../../ci/usage-read'
import { spawnSync } from '../helpers/bounded-child'
import { installFakeGh, type FakeGh, type FakeGhState } from '../helpers/fake-gh'
import { MACHINES_CI, reportSandbox, type ReportSandbox } from '../helpers/report-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')

// #1424 (FR-CIP-009) — `sf ci report` through the compiled CLI, in a child with no terminal on either end, with a stand-in `gh` first on its PATH: what a
// coding agent and a script see. One run of the CLI per spec.

const ROUTE = 'repos/example/project/actions/runs'
const STATE: FakeGhState = {
  routes: {
    [ROUTE]: { pages: [{ total_count: 1, workflow_runs: [{ id: 1, created_at: '2026-12-03T09:59:00Z', updated_at: '2026-12-03T14:00:00Z' }] }] },
    [`${ROUTE}/1/jobs`]: {
      pages: [
        {
          total_count: 3,
          jobs: [
            {
              id: 11,
              run_id: 1,
              run_attempt: 1,
              name: 'unit',
              labels: ['self-hosted', 'mac-mini'],
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-03T00:00:00Z',
              completed_at: '2026-12-03T14:12:00Z',
              steps: []
            },
            {
              id: 12,
              run_id: 1,
              run_attempt: 1,
              name: 'unit',
              labels: ['self-hosted', 'builder'],
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-03T10:00:00Z',
              completed_at: '2026-12-03T11:00:00Z',
              steps: []
            },
            {
              id: 13,
              run_id: 1,
              run_attempt: 1,
              name: 'lint',
              labels: ['ubuntu-latest'],
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-03T10:00:00Z',
              completed_at: '2026-12-03T10:30:00Z',
              steps: []
            }
          ]
        }
      ]
    }
  }
}

describe('sf ci report through the compiled CLI (#1424)', () => {
  let sandbox: ReportSandbox
  let scratch: string
  let forge: FakeGh

  beforeEach(() => {
    sandbox = reportSandbox(MACHINES_CI)
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-report-gh-')))
    forge = installFakeGh(scratch, STATE)
  })

  afterEach(() => {
    sandbox.cleanup()
    rmSync(scratch, { recursive: true, force: true })
  })

  const report = (...args: string[]) => spawnSync(process.execPath, [CLI, 'ci', 'report', ...args], { cwd: sandbox.root, encoding: 'utf8', env: forge.env() })

  it('gives the hours each machine ran in the month, from the forge, and exits 0', () => {
    const run = report('--month', '2026-12')

    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/mac-mini\s+14 h 12 min over 1 job/)
    expect(run.stdout).toMatch(/builder\s+1 h over 1 job/)
    expect(run.stdout).toContain('GitHub-hosted runners (no machine you lend): 30 min over 1 job')
    expect(run.stdout).toContain('CI usage per machine, 2026-12')
    expect(run.stderr).toBe('')
  })

  it('says what is unavailable without an executor: it is a degradation, not an error', () => {
    const run = report('--month', '2026-12')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('Executor measurements (breaches, suspensions, protected-site incidents): unavailable')
    expect(run.stdout).toContain('Jobs held back by the commitment of a machine: unavailable')
  })

  it('gives the same as a versioned object with --json', () => {
    const run = report('--month', '2026-12', '--json')

    expect(run.status).toBe(0)
    const json = JSON.parse(run.stdout)
    expect(json.reportVersion).toBe(1)
    expect(json.machines.map((machine: { label: string; seconds: number; hours: number }) => [machine.label, machine.seconds, machine.hours])).toEqual([
      ['mac-mini', 51_120, 14.2],
      ['builder', 3600, 1]
    ])
    expect(json.githubHosted).toEqual({ jobs: 1, seconds: 1800, hours: 0.5 })
    expect(json.forge).toMatchObject({ available: true, partial: false, runs: 1, jobs: 3 })
    expect(json.executor.available).toBe(false)
  })

  it('asks the forge for the runs and the jobs of the repository of the push remote, and only reads', () => {
    report('--month', '2026-12')

    const calls = forge.calls()
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls.every((call) => call.startsWith(ROUTE))).toBe(true)
    expect(calls.some((call) => call.startsWith(`${ROUTE}/1/jobs?filter=all`))).toBe(true)
  })

  /** The same project, where `builder` also lists the site `blog` among those it protects (a site is shown only under the label its machine declares). */
  const protectBlog = () => {
    const [mac, builder] = MACHINES_CI.resources.machines
    const ci = { resources: { ...MACHINES_CI.resources, machines: [mac, { ...builder, commitment: { protect: [{ label: 'blog', maxResponseMs: 800 }] } }] } }
    writeFileSync(join(sandbox.root, '.saasfoundry.json'), `${JSON.stringify({ version: '1.0.0', structure: 'cli', projectName: 'external', manifestVersion: 5, ci }, null, 2)}\n`)
  }
  const journalOf = (events: Record<string, unknown>[]) => {
    mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
    writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
  }

  it('adds the measurements of an executor from the journal in the Git directory (AC-2)', () => {
    protectBlog()
    journalOf([
      { v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', commitment: 'maxCores' },
      { v: 1, at: '2026-12-04T02:14:00Z', machine: 'mac-mini', type: 'suspension' },
      { v: 1, at: '2026-12-05T02:14:00Z', machine: 'builder', type: 'incident', site: 'blog' }
    ])

    const run = report('--month', '2026-12', '--json')

    expect(run.status).toBe(0)
    const json = JSON.parse(run.stdout)
    expect(json.executor).toMatchObject({ available: true, totals: { breaches: 1, suspensions: 1, incidents: 1 } })
    expect(json.machines[0]).toMatchObject({ label: 'mac-mini', hours: 14.2, executor: { breaches: 1, suspensions: 1, incidents: 0, byCommitment: { maxCores: 1 } } })
    expect(json.machines[1]).toMatchObject({ label: 'builder', executor: { incidents: 1, bySite: { blog: 1 } } })
  })

  it('prints no address that the journal carries: a site the machine does not list is withheld, in the text and in the JSON (M2)', () => {
    protectBlog()
    journalOf([
      { v: 1, at: '2026-12-05T02:14:00Z', machine: 'builder', type: 'incident', site: 'blog' },
      { v: 1, at: '2026-12-05T03:14:00Z', machine: 'builder', type: 'incident', site: 'https://10.0.0.5/admin' },
      { v: 1, at: '2026-12-05T04:14:00Z', machine: 'mac-mini', type: 'breach', commitment: 'ssh://10.0.0.5' }
    ])

    for (const args of [
      ['--month', '2026-12'],
      ['--month', '2026-12', '--json']
    ]) {
      const run = report(...args)
      expect(run.status).toBe(0)
      expect(run.stdout).not.toContain('10.0.0.5')
      expect(run.stdout).not.toContain('admin')
      expect(run.stdout).toContain('(withheld)')
      expect(run.stderr).toBe('')
    }
  })

  it('shows no text of the journal as it wrote it: a canary in every field appears nowhere, in the text and in the JSON (M2)', () => {
    protectBlog()
    journalOf([
      {
        v: 1,
        at: '2026-12-05T02:14:00Z',
        machine: 'builder',
        type: 'incident',
        site: 'CANARY-7f3a91',
        commitment: 'CANARY-7f3a91',
        job: 'CANARY-7f3a91',
        action: 'CANARY-7f3a91',
        to: 'CANARY-7f3a91'
      },
      { v: 1, at: '2026-12-05T03:14:00Z', machine: 'mac-mini', type: 'breach', commitment: 'CANARY-7f3a91', note: 'CANARY-7f3a91' },
      { v: 1, at: '2026-12-05T04:14:00Z', machine: 'CANARY-7f3a91', type: 'breach' }
    ])

    for (const args of [
      ['--month', '2026-12'],
      ['--month', '2026-12', '--json']
    ]) {
      const run = report(...args)
      expect(run.status).toBe(0)
      expect(run.stdout).not.toContain('CANARY-7f3a91')
      expect(run.stderr).not.toContain('CANARY-7f3a91')
    }
  })

  it('exits 1 and gives no hours when GitHub cannot be read, and the JSON says available false and not zero', () => {
    forge = installFakeGh(scratch, { fail: 'gh: Bad credentials (HTTP 401)' })

    const run = report('--month', '2026-12', '--json')

    expect(run.status).toBe(1)
    const json = JSON.parse(run.stdout)
    expect(json.forge).toMatchObject({ available: false, reason: 'gh is not signed in to GitHub (HTTP 401)' })
    expect(json.machines.map((machine: { hours: unknown }) => machine.hours)).toEqual([null, null])
  })

  it('exits 1 with the remediation for a value that is not a month', () => {
    const run = report('--month', '2026-13')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('sf ci report: --month takes a month as YYYY-MM')
    expect(run.stderr).toContain('--month 2026-12')
    expect(forge.calls()).toEqual([])
  })

  it('exits 1 outside a Git checkout', () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-report-nogit-')))
    try {
      const run = spawnSync(process.execPath, [CLI, 'ci', 'report', '--month', '2026-12'], { cwd: outside, encoding: 'utf8', env: { ...forge.env(), GIT_CEILING_DIRECTORIES: tmpdir() } })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('this is not a Git checkout')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('says in --help what it takes', () => {
    const run = spawnSync(process.execPath, [CLI, 'ci', 'report', '--help'], { cwd: sandbox.root, encoding: 'utf8', env: forge.env() })

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('--month [month]')
    expect(run.stdout).toContain('--json')
  })
})
