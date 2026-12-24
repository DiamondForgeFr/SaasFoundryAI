import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { EXECUTOR_JOURNAL_FILE } from '../../ci/executor-journal'
import { spawnSync } from '../helpers/bounded-child'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'
import { reportSandbox, type ReportSandbox } from '../helpers/report-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')

// #1423 (FR-CIP-008) — `sf ci events` and `kinds[].allowed` of `sf ci placement --json` through the compiled CLI, in a child with no terminal on either end:
// what a coding agent and a script see. The command only reads, never reaches GitHub, and a reschedule it tells does not move the placement.

const CI = {
  resources: {
    github: {},
    local: {},
    machines: [
      { label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, via: 'executor', commitment: { maxCores: 4, whenBusy: 'next' } },
      { label: 'builder', platform: 'linux', trusted: false }
    ]
  }
}
const event = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })

describe('sf ci events through the compiled CLI (#1423)', () => {
  let sandbox: ReportSandbox

  beforeEach(() => {
    // no remote: nothing here reaches GitHub, and `sf ci placement` reads no visibility
    sandbox = reportSandbox(CI, null)
    // the jobs of the project: a journal names a job, and it is shown only when the project declares it
    mkdirSync(join(sandbox.root, '.molten'), { recursive: true })
    writeFileSync(join(sandbox.root, '.molten', 'project.json'), JSON.stringify({ ci: { jobs: ['unit', 'old', 'a', 'b', 'c'].map((name) => ({ name })) } }))
  })
  afterEach(() => sandbox.cleanup())

  const journal = (...lines: string[]) => {
    mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
    writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), `${lines.join('\n')}\n`)
  }
  const env = { ...sandboxGitEnv(), SF_SKILL_NO_WARN: '1' }
  const sf = (...args: string[]) => spawnSync(process.execPath, [CLI, 'ci', ...args], { cwd: sandbox.root, encoding: 'utf8', env })

  it('says that no executor recorded anything, and exits 0, when there is no journal', () => {
    const run = sf('events')
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('No executor has recorded anything here')
    expect(run.stdout).not.toMatch(/nothing happened/i)
    expect(run.stderr).toBe('')
  })

  it('tells each event with what was done and what is left to do, and exits 0', () => {
    journal(event({ commitment: 'maxCores', job: 'unit', action: 'rescheduled', to: 'github', kind: 'agentTests' }))
    const run = sf('events')
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('2026-12-03 02:14Z  mac-mini  breach of maxCores, job unit (agent tests while coding)')
    expect(run.stdout).toContain('the executor rescheduled the job to github.')
    expect(run.stdout).toContain('The placement is unchanged')
    expect(run.stdout).toContain('to do:')
  })

  it('gives the same as a versioned object with --json, filtered by --machine, --since and --limit', () => {
    journal(
      event({ job: 'old', at: '2026-11-01T00:00:00Z' }),
      event({ job: 'a' }),
      event({ job: 'b', machine: 'builder', at: '2026-12-04T00:00:00Z' }),
      event({ job: 'c', at: '2026-12-05T00:00:00Z' })
    )
    const run = sf('events', '--json', '--machine', 'mac-mini', '--since', '2026-12-01', '--limit', '1')
    expect(run.status).toBe(0)
    const json = JSON.parse(run.stdout)
    expect(json.eventsVersion).toBe(1)
    expect(json.filters).toEqual({ machine: 'mac-mini', since: '2026-12-01T00:00:00.000Z', limit: 1 })
    expect(json.total).toBe(2)
    expect(json.events.map((one: { job: string }) => one.job)).toEqual(['c'])
  })

  it('shows a job that the project does not declare as such, and never as the journal wrote it, in the text and in the JSON (M2)', () => {
    const hostile = ['build.example.com:22', 'localhost:8080', 'db.internal', '[::1]:22', 'fe80::1%en0', '10%2E0%2E0%2E1', 'lint/unit', 'release 1.0.0.1']
    journal(event({ job: 'unit' }), ...hostile.map((job, index) => event({ job, at: `2026-12-0${index + 1}T00:00:00Z` })))
    const text = sf('events')
    const json = sf('events', '--json')
    expect(text.status).toBe(0)
    expect(json.status).toBe(0)
    expect(text.stdout).toContain('job unit')
    expect(text.stdout).toContain('a job this project does not declare')
    expect(text.stdout).toContain('8 event(s) carry a job that this project does not declare')
    for (const job of hostile) {
      expect(text.stdout).not.toContain(job)
      expect(json.stdout).not.toContain(job)
    }
    expect(JSON.parse(json.stdout).events.filter((one: { job: string }) => one.job === 'a job this project does not declare')).toHaveLength(8)
  })

  it('shows no text of the journal as it wrote it: a canary in every field appears nowhere, in the text and in the JSON', () => {
    journal(
      event({ commitment: 'CANARY-7f3a91', site: 'CANARY-7f3a91', job: 'CANARY-7f3a91', action: 'CANARY-7f3a91', to: 'CANARY-7f3a91', kind: 'CANARY-7f3a91', note: 'CANARY-7f3a91' }),
      event({ machine: 'CANARY-7f3a91' }),
      JSON.stringify({ v: 1, at: 'CANARY-7f3a91', machine: 'mac-mini', type: 'breach' }),
      'CANARY-7f3a91'
    )
    for (const args of [['events'], ['events', '--json']]) {
      const run = sf(...args)
      expect(run.stdout).not.toContain('CANARY-7f3a91')
      expect(run.stderr).not.toContain('CANARY-7f3a91')
    }
  })

  it.each([
    [['events', '--machine', 'ghost'], /sf ci events: --machine "ghost" is not a machine that ci\.resources\.machines declares/],
    [['events', '--since', 'soon'], /sf ci events: --since takes a day or an instant/],
    [['events', '--limit', '0'], /sf ci events: --limit takes a whole number from 1 to 500/]
  ])('refuses %j with exit 1 and a message', (args, message) => {
    const run = sf(...args)
    expect(run.status).toBe(1)
    expect(run.stderr).toMatch(message)
    expect(run.stdout).toBe('')
  })

  it('refuses a word that nobody asked for', () => {
    const run = sf('events', 'everything')
    expect(run.status).not.toBe(0)
    expect(run.stderr).toMatch(/too many arguments/i)
  })

  it('exits 1 outside a Git checkout, and says so', () => {
    const outside = spawnSync(process.execPath, [CLI, 'ci', 'events'], { cwd: tmpdir(), encoding: 'utf8', env })
    expect(outside.status).toBe(1)
    expect(outside.stderr).toContain('this is not a Git checkout')
  })

  describe('sf ci placement never reads the journal', () => {
    it('gives the same placement, byte for byte, with no journal and with a journal full of reschedules', () => {
      const before = sf('placement', '--json')
      journal(
        event({ type: 'suspension', action: 'rescheduled', to: 'github', kind: 'prReady' }),
        event({ type: 'suspension', action: 'rescheduled', to: 'builder', kind: 'nightly' }),
        event({ type: 'suspension', action: 'rescheduled', to: 'local', kind: 'agentTests' })
      )
      const after = sf('placement', '--json')
      expect(before.status).toBe(0)
      expect(after.stdout).toBe(before.stdout)
      expect(sf('placement').stdout).toBe(sf('placement').stdout)
    })

    it('carries kinds[].allowed, in fallback order and never this computer, and keeps the version', () => {
      const run = sf('placement', '--json')
      expect(run.status).toBe(0)
      const json = JSON.parse(run.stdout)
      expect(json.placementVersion).toBe(1)
      for (const kind of json.kinds) expect(kind.allowed).toEqual(['mac-mini', 'builder', 'github'])
      expect(JSON.stringify(json)).not.toContain('"allowed":["local"')
    })
  })
})
