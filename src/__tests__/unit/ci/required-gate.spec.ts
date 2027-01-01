import { readFileSync } from 'node:fs'
import path from 'node:path'
import { load } from 'js-yaml'

import { renderWorkflowTemplate } from '../../../ci/workflow-render'

const ROOT = path.resolve(__dirname, '../../../..')
const FILES = ['.github/workflows/test.yml', 'scaffolds/shared/validation/test.workflow.yml']
interface Job {
  name: string
  needs?: string[]
  permissions?: Record<string, string>
  'timeout-minutes'?: number
  steps: Array<{ uses?: string; with?: { script?: string; retries?: number } }>
}
// The template holds every render of the workflow (#1419, #1423): what is compared with the workflow of this repository is the render of a project that chose nothing
function workflow(file: string): { jobs: Record<string, Job> } {
  return load(
    renderWorkflowTemplate(readFileSync(path.join(ROOT, file), 'utf8'))
      .replaceAll('{{CI_PR_BRANCHES_JSON}}', '["develop","master"]')
      .replaceAll('{{CI_PUSH_BRANCHES_JSON}}', '["develop","master","rc-*"]')
      .replaceAll('{{VALIDATION_MAIN_BRANCH_JSON}}', '"master"')
      .replaceAll('{{VALIDATION_PROFILE}}', 'monorepo')
  ) as { jobs: Record<string, Job> }
}
function script(file: string): string {
  const source = workflow(file).jobs.required_gate.steps.find((step) => step.with?.script)?.with?.script
  if (!source) throw new Error('Missing required-gate polling script')
  return source
}
function verdict(conclusion: string | null = 'success', status = 'completed', runId = 101) {
  return { name: 'CI / Validation result', status, conclusion, run_id: runId }
}
/** What Octokit throws for an HTTP error: an Error carrying the response status. */
function httpError(status: number, message = 'Bad Gateway') {
  return Object.assign(new Error(message), { status })
}

/** One answer of the mocked GitHub API: the jobs of the run, or the error the call throws. */
type Answer = ReturnType<typeof verdict>[] | Error

/**
 * The mocked run of the gate: `start()` runs the inline script and rejects when the script throws.
 * The timers are fake: each wait advances the clock and is recorded in `delays`. The last answer repeats.
 */
function harness(responses: Answer[], apiError?: Error, attempt: string | undefined = '2') {
  let time = 0
  const delays: number[] = []
  const github = {
    paginate: jest.fn(async () => {
      if (apiError) throw apiError
      const next = responses.length > 1 ? responses.shift() : responses[0]
      if (!Array.isArray(next)) throw next
      return next
    })
  }
  const core = { info: jest.fn(), warning: jest.fn(), setFailed: jest.fn() }
  const context = { runId: 101, repo: { owner: 'test-owner', repo: 'test-repo' } }
  const run = new Function('github', 'context', 'core', 'process', 'Date', 'setTimeout', `return (async () => {${script(FILES[0])}})()`)
  const start = () =>
    run(github, context, core, { env: { GITHUB_RUN_ATTEMPT: attempt } }, { now: () => time }, (callback: () => void, milliseconds: number) => {
      delays.push(milliseconds)
      time += milliseconds
      callback()
    })
  return { github, core, delays, start }
}

describe('required gate visibility and verdict isolation', () => {
  it.each(FILES)('%s creates the stable required check without waiting on dependencies', (file) => {
    const jobs = workflow(file).jobs
    expect(jobs.required_gate.name).toBe('CI / Required gate')
    expect(jobs.required_gate.needs).toBeUndefined()
    expect(jobs.required_gate.permissions).toEqual({ actions: 'read' })
    expect(jobs.required_gate['timeout-minutes']).toBe(90)
    expect(jobs.required_gate.steps).toHaveLength(1)
    expect(jobs.required_gate.steps[0].uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/)
    expect(jobs.validation_result.name).toBe('CI / Validation result')
    expect(jobs.validation_result.needs).toEqual(expect.arrayContaining(['classify', 'lifecycle']))
  })

  it('uses the same inline wrapper in contributor and generated workflows', () => {
    expect(script(FILES[0])).toBe(script(FILES[1]))
  })

  // The script owns the retry policy: the action's own `retries` would run underneath it, silently
  // multiplying the tries of a persistent error and leaving no line in the log (#1404).
  it.each(FILES)('%s leaves the retry policy to the script, not to the action', (file) => {
    expect(workflow(file).jobs.required_gate.steps[0].with).not.toHaveProperty('retries')
  })

  async function execute(responses: Answer[], apiError?: Error, attempt: string | undefined = '2') {
    const run = harness(responses, apiError, attempt)
    await run.start()
    return run
  }

  it('stays pending when the verdict is absent or running, then accepts current-attempt success', async () => {
    const { github, core } = await execute([[], [verdict(null, 'in_progress')], [verdict()]])
    expect(github.paginate).toHaveBeenCalledTimes(3)
    expect(github.paginate).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
      owner: 'test-owner',
      repo: 'test-repo',
      run_id: 101,
      attempt_number: 2,
      per_page: 100
    })
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.info.mock.calls.filter(([message]) => message.includes('stays pending'))).toHaveLength(2)
    expect(core.info).toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it.each(['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', 'action_required', 'stale', null])('rejects completed verdict %s', async (conclusion) => {
    const { core } = await execute([[verdict(conclusion)]])
    expect(core.setFailed).toHaveBeenCalled()
    expect(core.info).not.toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it('rejects an ambiguous verdict instead of accepting the first success', async () => {
    const { core } = await execute([[verdict(), verdict('failure')]])
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Ambiguous'))
  })

  it('rejects a verdict from another run', async () => {
    const { core } = await execute([[verdict('success', 'completed', 100)]])
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('another run'))
  })

  it('times out safely if the current verdict never appears', async () => {
    const { core } = await execute([[]])
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Timed out'))
  })

  it('propagates API failure instead of making an unavailable check green', async () => {
    await expect(execute([[]], new Error('API unavailable'))).rejects.toThrow('API unavailable')
  })

  it.each(['', '0', '-1', 'invalid', '1.5'])('rejects invalid attempt %s without fetching another attempt', async (attempt) => {
    const { github, core } = await execute([[verdict()]], undefined, attempt)
    expect(github.paginate).not.toHaveBeenCalled()
    expect(core.setFailed).toHaveBeenCalledWith('Missing or invalid workflow run attempt.')
  })
})

describe('required gate retries of transient GitHub API errors (#1404)', () => {
  it('retries a 502, logs the retry and its reason, and goes green on the success that follows', async () => {
    const run = harness([httpError(502), [verdict()]])
    await run.start()
    expect(run.github.paginate).toHaveBeenCalledTimes(2)
    expect(run.delays).toEqual([5000])
    expect(run.core.warning).toHaveBeenCalledTimes(1)
    expect(run.core.warning).toHaveBeenCalledWith('GitHub API call failed with HTTP 502 (try 1 of 5), retrying in 5s: Bad Gateway')
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it.each([500, 502, 503, 504])('fails a persistent %i after the last try, with the status code in the message', async (status) => {
    const run = harness([httpError(status, 'Service trouble')])
    await expect(run.start()).rejects.toThrow(`GitHub API call still failing with HTTP ${status} after 5 tries: Service trouble`)
    expect(run.github.paginate).toHaveBeenCalledTimes(5)
    expect(run.delays).toEqual([5000, 10000, 20000, 40000])
    expect(run.core.warning).toHaveBeenCalledTimes(4)
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).not.toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it.each([
    ['a reset socket', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['a lookup failure carried by the cause', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })],
    ['a bare fetch failure', new TypeError('fetch failed')]
  ])('retries a network error: %s', async (_name, error) => {
    const run = harness([error, [verdict()]])
    await run.start()
    expect(run.github.paginate).toHaveBeenCalledTimes(2)
    expect(run.core.warning).toHaveBeenCalledWith(expect.stringMatching(/^GitHub API call failed with network error.*try 1 of 5/))
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it.each([400, 401, 403, 404, 422, 429])('fails a %i at once, without any retry', async (status) => {
    const run = harness([httpError(status, 'Not Found'), [verdict()]])
    await expect(run.start()).rejects.toThrow(`GitHub API call failed with HTTP ${status}, not retried: Not Found`)
    expect(run.github.paginate).toHaveBeenCalledTimes(1)
    expect(run.delays).toEqual([])
    expect(run.core.warning).not.toHaveBeenCalled()
  })

  it('gives every read its own tries, so a blip after a long wait does not use up the budget', async () => {
    const run = harness([[], httpError(503), httpError(504), [verdict(null, 'in_progress')], httpError(502), [verdict()]])
    await run.start()
    expect(run.github.paginate).toHaveBeenCalledTimes(6)
    // 15 s between polls, 5 s after the first read of each failing poll.
    expect(run.delays).toEqual([15000, 5000, 10000, 15000, 5000])
    expect(run.core.warning).toHaveBeenCalledTimes(3)
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('logs one short line of an error whose body is a page', async () => {
    const run = harness([httpError(502, `<html>\n<body>${'Bad Gateway '.repeat(100)}</body>\n</html>`), [verdict()]])
    await run.start()
    const [message] = run.core.warning.mock.calls[0]
    expect(message).not.toContain('\n')
    expect(message.length).toBeLessThan(300)
  })
})
