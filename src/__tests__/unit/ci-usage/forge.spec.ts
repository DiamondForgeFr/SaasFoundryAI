import { describeGhFailure, FORGE_MAX_REQUESTS, readForgeJobs, type ForgeReading } from '../../../ci/usage-forge'
import { fakeForge, ghError, job, type FakeRun } from '../../helpers/fake-forge'

// #1424 (FR-CIP-009, AC-1) — what the report reads of the forge, with a forge that has the limits of the real one: pages of 100, the first 1000
// results of a search and no more, the jobs of the latest attempt unless it is told `filter=all`. Nothing here reaches GitHub.

const repository = { host: 'github.com', owner: 'example', repo: 'project' }
const FROM = new Date('2026-12-01T00:00:00Z')
const TO = new Date('2027-01-01T00:00:00Z')

const run = (id: number, created: string, jobs = [job(id * 10, created, created)], updated?: string): FakeRun => ({ id, created_at: created, ...(updated ? { updated_at: updated } : {}), jobs })

const read = (forge: ReturnType<typeof fakeForge>, extra: Record<string, unknown> = {}) => readForgeJobs({ gh: forge.gh, repository, from: FROM, to: TO, ...extra })

function jobsOf(reading: ForgeReading) {
  if (reading.status !== 'read') throw new Error(`the forge was not read: ${reading.reason}`)
  return reading
}

describe('readForgeJobs', () => {
  it('reads the jobs of the runs created in the month, one call for the list and one for the jobs of each run', async () => {
    const forge = fakeForge([run(1, '2026-12-03T10:00:00Z'), run(2, '2026-12-04T10:00:00Z')])

    const reading = jobsOf(await read(forge))

    expect(reading.jobs.map((candidate) => candidate.id).sort()).toEqual([10, 20])
    expect(reading.runs).toBe(2)
    expect(reading.partial).toBe(false)
    expect(reading.problems).toEqual([])
    expect(forge.calls.filter((call) => call.includes('/jobs'))).toHaveLength(2)
  })

  it('asks the repository it is given, on its host, and nothing else', async () => {
    const calls: string[][] = []
    await readForgeJobs({
      gh: async (args) => {
        calls.push(args)
        return JSON.stringify({ total_count: 0, workflow_runs: [] })
      },
      repository: { host: 'ghe.example.test', owner: 'acme', repo: 'widgets' },
      from: FROM,
      to: TO
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].slice(0, 3)).toEqual(['api', '--hostname', 'ghe.example.test'])
    expect(calls[0][3]).toMatch(/^repos\/acme\/widgets\/actions\/runs\?/)
  })

  describe('pagination', () => {
    it('reads every page of the runs: 250 runs are three pages of the list', async () => {
      const runs = Array.from({ length: 250 }, (_, index) => run(index + 1, new Date(Date.parse('2026-12-02T00:00:00Z') + index * 60_000).toISOString()))
      const forge = fakeForge(runs)

      const reading = jobsOf(await read(forge))

      expect(reading.runs).toBe(250)
      expect(reading.jobs).toHaveLength(250)
      expect(forge.calls.filter((call) => /actions\/runs\?/.test(call) && /per_page=100/.test(call))).toHaveLength(3)
      expect(reading.partial).toBe(false)
    })

    it('reads every page of the jobs of a run: a matrix of 230 jobs is three pages', async () => {
      const matrix = Array.from({ length: 230 }, (_, index) => job(1000 + index, '2026-12-05T10:00:00Z', '2026-12-05T10:05:00Z'))
      const forge = fakeForge([run(1, '2026-12-05T09:59:00Z', matrix)])

      const reading = jobsOf(await read(forge))

      expect(reading.jobs).toHaveLength(230)
      expect(forge.calls.filter((call) => call.includes('/jobs'))).toHaveLength(3)
      expect(reading.partial).toBe(false)
    })

    it('stops at the last page: a run of exactly 100 jobs does not ask for a fourth page that is empty of meaning', async () => {
      const hundred = Array.from({ length: 100 }, (_, index) => job(2000 + index, '2026-12-05T10:00:00Z', '2026-12-05T10:05:00Z'))
      const forge = fakeForge([run(1, '2026-12-05T09:59:00Z', hundred)])

      const reading = jobsOf(await read(forge))

      expect(reading.jobs).toHaveLength(100)
      expect(forge.calls.filter((call) => call.includes('/jobs'))).toHaveLength(1)
    })
  })

  describe('the limit of a search', () => {
    it('cuts the window in two when GitHub would stop at 1000 results, and reads every run: 1200 runs are all read, none twice', async () => {
      const runs = Array.from({ length: 1200 }, (_, index) => run(index + 1, new Date(Date.parse('2026-12-01T00:00:00Z') + index * 1_800_000).toISOString(), []))
      const forge = fakeForge(runs, { searchCap: 1000 })

      const reading = jobsOf(await read(forge))

      expect(reading.runs).toBe(1200)
      expect(reading.partial).toBe(false)
      expect(reading.problems).toEqual([])
    })

    it('says the read is partial when an hour alone holds more runs than a search can give', async () => {
      // created in the same second, so that no cut of the window can separate them
      const runs = Array.from({ length: 1100 }, (_, index) => run(index + 1, '2026-12-10T10:00:00Z', []))
      const forge = fakeForge(runs, { searchCap: 1000 })

      const reading = jobsOf(await read(forge))

      expect(reading.partial).toBe(true)
      expect(reading.runs).toBeLessThan(1100)
      expect(reading.problems.join('\n')).toContain('at most 1000 runs')
    })
  })

  describe('re-runs', () => {
    it('asks for the jobs of every attempt, and counts the attempts a re-run made as jobs of their own', async () => {
      const attempts = [job(1, '2026-12-05T10:00:00Z', '2026-12-05T10:10:00Z', { run_attempt: 1 }), job(2, '2026-12-05T11:00:00Z', '2026-12-05T11:20:00Z', { run_attempt: 2 })]
      const forge = fakeForge([run(1, '2026-12-05T09:59:00Z', attempts)])

      const reading = jobsOf(await read(forge))

      expect(reading.jobs.map((candidate) => [candidate.id, candidate.attempt])).toEqual([
        [1, 1],
        [2, 2]
      ])
      expect(forge.calls.find((call) => call.includes('/jobs'))).toContain('filter=all')
    })

    it('reads the jobs of a run created before the month when it was re-run in it, and leaves alone one that was not touched since', async () => {
      const rerun = run(1, '2026-11-20T10:00:00Z', [job(1, '2026-12-02T10:00:00Z', '2026-12-02T10:30:00Z', { run_attempt: 2 })], '2026-12-02T10:30:00Z')
      const untouched = run(2, '2026-11-25T10:00:00Z', [job(2, '2026-11-25T10:00:00Z', '2026-11-25T10:30:00Z')], '2026-11-25T10:30:00Z')
      const forge = fakeForge([rerun, untouched])

      const reading = jobsOf(await read(forge))

      expect(reading.jobs.map((candidate) => candidate.id)).toEqual([1])
      expect(forge.calls.some((call) => call.includes('runs/2/jobs'))).toBe(false)
    })

    it('does not look further back than a run can be re-run', async () => {
      const tooOld = run(1, '2026-10-01T10:00:00Z', [job(1, '2026-12-02T10:00:00Z', '2026-12-02T10:30:00Z')], '2026-12-02T10:30:00Z')
      const forge = fakeForge([tooOld])

      const reading = jobsOf(await read(forge))

      expect(reading.runs).toBe(0)
      expect(reading.jobs).toEqual([])
    })

    it('does not read the jobs of a run created after the month', async () => {
      const forge = fakeForge([run(1, '2027-01-01T00:00:01Z')])

      const reading = jobsOf(await read(forge))

      expect(reading.jobs).toEqual([])
    })
  })

  describe('a read that fails', () => {
    it('is unavailable, and not zero hours, when not one call worked: the reason names no repository', async () => {
      const forge = fakeForge([run(1, '2026-12-03T10:00:00Z')], { fail: () => ghError('gh: Not Found (HTTP 404)') })

      const reading = await read(forge)

      expect(reading).toEqual({ status: 'unavailable', reason: 'GitHub does not know the repository, or gh has no access to it (HTTP 404)' })
      expect(forge.calls).toHaveLength(1)
    })

    it('is unavailable when gh is not installed, and asks nothing more', async () => {
      const forge = fakeForge([], { fail: () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })
      expect(await read(forge)).toEqual({ status: 'unavailable', reason: 'gh is not installed' })
    })

    it('is partial when the jobs of one run cannot be read, and says which kind of failure, for how many runs', async () => {
      const forge = fakeForge([run(1, '2026-12-03T10:00:00Z'), run(2, '2026-12-04T10:00:00Z'), run(3, '2026-12-05T10:00:00Z')], {
        fail: (path) => (path.endsWith('/runs/2/jobs') ? ghError('gh: Server Error (HTTP 502)') : undefined)
      })

      const reading = jobsOf(await read(forge))

      expect(reading.partial).toBe(true)
      expect(reading.jobs.map((candidate) => candidate.id).sort()).toEqual([10, 30])
      expect(reading.problems).toEqual(['the jobs of 1 run(s) could not be read (GitHub answered HTTP 502)'])
    })

    it('is partial, and stops asking, once GitHub says its rate limit is reached', async () => {
      const runs = Array.from({ length: 30 }, (_, index) => run(index + 1, `2026-12-${String(index + 1).padStart(2, '0')}T10:00:00Z`))
      let jobCalls = 0
      const forge = fakeForge(runs, {
        fail: (path) => {
          if (!path.endsWith('/jobs')) return undefined
          jobCalls += 1
          return jobCalls > 3 ? ghError('gh: API rate limit exceeded (HTTP 403)') : undefined
        }
      })

      const reading = jobsOf(await read(forge, { concurrency: 1 }))

      expect(reading.partial).toBe(true)
      expect(reading.jobs).toHaveLength(3)
      // the fourth call was refused, and the 26 after it were never made
      expect(jobCalls).toBe(4)
      expect(reading.problems).toEqual(["the jobs of 27 run(s) could not be read (GitHub's rate limit was reached)"])
    })

    it('is partial when a later page of the runs cannot be read, and keeps the pages it has', async () => {
      const runs = Array.from({ length: 150 }, (_, index) => run(index + 1, new Date(Date.parse('2026-12-02T00:00:00Z') + index * 60_000).toISOString()))
      const forge = fakeForge(runs, { fail: (path, query) => (path.endsWith('/actions/runs') && query.get('page') === '2' ? ghError('gh: Server Error (HTTP 500)') : undefined) })

      const reading = jobsOf(await read(forge))

      expect(reading.partial).toBe(true)
      expect(reading.runs).toBe(100)
      expect(reading.problems[0]).toContain('page 2 of the runs')
      expect(reading.problems[0]).toContain('GitHub answered HTTP 500')
    })

    it('is partial, and says it stopped, when the read would take more requests than it is allowed', async () => {
      const runs = Array.from({ length: 10 }, (_, index) => run(index + 1, `2026-12-${String(index + 1).padStart(2, '0')}T10:00:00Z`))
      const forge = fakeForge(runs)

      const reading = jobsOf(await read(forge, { maxRequests: 4, concurrency: 1 }))

      expect(reading.partial).toBe(true)
      expect(reading.requests).toBe(4)
      expect(reading.jobs).toHaveLength(3)
      expect(reading.problems).toEqual(['the jobs of 7 run(s) could not be read (the read stopped after 4 requests)'])
      expect(FORGE_MAX_REQUESTS).toBeGreaterThan(1000)
    })

    it('is partial when GitHub answers in a form it does not document, and does not count what it cannot read', async () => {
      const gh = async (args: string[]) => {
        const endpoint = args[args.length - 1]
        if (endpoint.includes('/jobs')) return JSON.stringify({ total_count: 2, jobs: [{ id: 'not a number' }, { id: 5, name: 'ok', labels: ['x'], status: 'completed' }] })
        return JSON.stringify({ total_count: 2, workflow_runs: [{ id: 1, created_at: '2026-12-03T10:00:00Z', updated_at: '2026-12-03T10:00:00Z' }, { id: 'nope' }] })
      }

      const reading = jobsOf(await readForgeJobs({ gh, repository, from: FROM, to: TO }))

      expect(reading.partial).toBe(true)
      expect(reading.jobs.map((candidate) => candidate.id)).toEqual([5])
      expect(reading.problems).toEqual(
        expect.arrayContaining(['1 run(s) listed by GitHub are not in the form it documents and were not read', '1 job(s) listed by GitHub are not in the form it documents and were not read'])
      )
    })

    it('is unavailable when GitHub answers something that is not a JSON object', async () => {
      for (const answer of ['<html>', '[]', 'null', '']) {
        const reading = await readForgeJobs({ gh: async () => answer, repository, from: FROM, to: TO })
        expect(reading).toEqual({ status: 'unavailable', reason: 'GitHub answered something that is not a JSON object' })
      }
    })
  })

  it('keeps no runner name: what it hands on has labels and timings, and not who ran the job', async () => {
    const forge = fakeForge([run(1, '2026-12-03T10:00:00Z', [job(1, '2026-12-03T10:00:00Z', '2026-12-03T10:05:00Z', { runner_name: 'mac-mini.internal.example' })])])

    const reading = jobsOf(await read(forge))

    expect(JSON.stringify(reading)).not.toContain('internal.example')
  })
})

describe('describeGhFailure', () => {
  it.each([
    [{ code: 'ENOENT' }, 'gh is not installed', true],
    [{ stderr: 'gh: API rate limit exceeded for user (HTTP 403)' }, "GitHub's rate limit was reached", true],
    [{ stderr: 'gh: Bad credentials (HTTP 401)' }, 'gh is not signed in to GitHub (HTTP 401)', true],
    [{ stderr: 'gh: Resource not accessible (HTTP 403)' }, 'GitHub refused the read: gh has no access to the repository, or to its workflow runs (HTTP 403)', true],
    [{ stderr: 'gh: Not Found (HTTP 404)' }, 'GitHub does not know the repository, or gh has no access to it (HTTP 404)', true],
    [{ stderr: 'gh: Bad Gateway (HTTP 502)' }, 'GitHub answered HTTP 502', false],
    [{ killed: true, code: null }, 'GitHub did not answer in time', false],
    [{ stderr: 'To get started with GitHub CLI, please run:  gh auth login' }, 'gh is not signed in to GitHub', true],
    [{ stderr: 'something else' }, 'gh failed', false]
  ])('names %j in words that locate nothing', (error, reason, stop) => {
    expect(describeGhFailure(error)).toEqual({ reason, stop })
  })

  it('never echoes what gh printed beyond the status', () => {
    const failure = describeGhFailure(Object.assign(new Error('Command failed: gh api repos/secret-owner/secret-repo/actions/runs'), { stderr: 'gh: Not Found (HTTP 404) token ghp_abcdef' }))
    expect(JSON.stringify(failure)).not.toMatch(/secret|ghp_/)
  })
})
