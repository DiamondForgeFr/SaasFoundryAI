import { load } from 'js-yaml'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import type { CiWorkflowPlan } from '../../../ci/workflow-plan'

// #1419 (FR-CIP-005) — the job that waits, on GitHub, for the statuses the local CI publishes on the head of a pull request whose checks run on
// this computer. Its script is run as it is rendered, with a mocked GitHub API and a fake clock.

const SHA = 'a'.repeat(40)
const REQUIRED = ['local-lint', 'local-unit']
const PLAN: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'github' }, release: { type: 'github' } },
  localStatuses: REQUIRED
}

type Status = { context: string; state: string }
/** What one poll of the API answers: the statuses of the commit (newest first), or the error the call throws. */
type Answer = Status[] | Error

const httpError = (status: number, message = 'Bad Gateway') => Object.assign(new Error(message), { status })

async function script(): Promise<string> {
  const rendered = renderValidationWorkflow(await readValidationWorkflowTemplate(), { profile: 'monorepo', mainBranch: 'master', plan: PLAN })
  const job = (load(rendered) as { jobs: Record<string, { steps: Array<{ with?: { script?: string } }> }> }).jobs.local_statuses
  const source = job.steps[0].with?.script
  if (!source) throw new Error('Missing local statuses script')
  return source
}

/** The last answer repeats. Every wait advances the clock and is recorded in `delays`. */
async function harness(answers: Answer[], env: Record<string, string> = { REQUIRED_STATUSES: JSON.stringify(REQUIRED), HEAD_SHA: SHA }) {
  let time = 0
  const delays: number[] = []
  const github = {
    paginate: jest.fn(async () => {
      const next = answers.length > 1 ? answers.shift() : answers[0]
      if (!Array.isArray(next)) throw next
      return next
    })
  }
  const core = { info: jest.fn(), warning: jest.fn(), setFailed: jest.fn() }
  const context = { repo: { owner: 'test-owner', repo: 'test-repo' } }
  const run = new Function('github', 'context', 'core', 'process', 'Date', 'setTimeout', `return (async () => {${await script()}})()`)
  const start = () =>
    run(github, context, core, { env }, { now: () => time }, (callback: () => void, milliseconds: number) => {
      delays.push(milliseconds)
      time += milliseconds
      callback()
    })
  return { github, core, delays, start }
}

const green = REQUIRED.map((context) => ({ context, state: 'success' }))

describe('the job that waits for the local statuses', () => {
  it('asks for the statuses of the head commit of the pull request, a page at a time', async () => {
    const run = await harness([green])
    await run.start()
    expect(run.github.paginate).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/commits/{ref}/statuses', { owner: 'test-owner', repo: 'test-repo', ref: SHA, per_page: 100 })
  })

  it('is green when every required status is a success', async () => {
    const run = await harness([green])
    await run.start()
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).toHaveBeenCalledWith(`The local CI is green on ${SHA}.`)
  })

  it('waits while a status is missing or pending, then goes green', async () => {
    const run = await harness([
      [],
      [
        { context: 'local-lint', state: 'success' },
        { context: 'local-unit', state: 'pending' }
      ],
      green
    ])
    await run.start()
    expect(run.delays).toEqual([30000, 30000])
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).toHaveBeenCalledWith(`The local CI is green on ${SHA}.`)
  })

  it.each(['failure', 'error'])('fails at once on a %s status, naming it', async (state) => {
    const run = await harness([
      [
        { context: 'local-lint', state: 'success' },
        { context: 'local-unit', state }
      ]
    ])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(`The local CI failed on ${SHA}: local-unit.`)
    expect(run.delays).toEqual([])
  })

  it('reads the newest status of a context, which the API lists first: a green run after a red one is green', async () => {
    const run = await harness([
      [
        { context: 'local-lint', state: 'success' },
        { context: 'local-unit', state: 'success' },
        { context: 'local-lint', state: 'failure' }
      ]
    ])
    await run.start()
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('reads the newest status of a context: a red run after a green one is red', async () => {
    const run = await harness([
      [
        { context: 'local-lint', state: 'failure' },
        { context: 'local-unit', state: 'success' },
        { context: 'local-lint', state: 'success' }
      ]
    ])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(`The local CI failed on ${SHA}: local-lint.`)
  })

  it('is not satisfied by a status that is not one it requires', async () => {
    const run = await harness([
      [
        { context: 'local-lint', state: 'success' },
        { context: 'something-else', state: 'success' }
      ]
    ])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Timed out'))
  })

  it('times out when a status never comes, saying how to go on', async () => {
    const run = await harness([[]])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Timed out waiting for the local CI statuses'))
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('re-run this job'))
  })

  it.each([400, 401, 403, 404, 422])('fails a %i at once: an answer it cannot read is never a green check', async (status) => {
    const run = await harness([httpError(status, 'Not Found'), green])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(`GitHub API call failed with HTTP ${status}, not retried: Not Found`)
    expect(run.github.paginate).toHaveBeenCalledTimes(1)
  })

  it.each([500, 502, 503])('tries again after a %i, logs it, and goes green on the answer that follows', async (status) => {
    const run = await harness([httpError(status), green])
    await run.start()
    expect(run.core.warning).toHaveBeenCalledWith(`GitHub API call failed (HTTP ${status}), trying again in 30s.`)
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('tries again after a network error', async () => {
    const run = await harness([new TypeError('fetch failed'), green])
    await run.start()
    expect(run.core.warning).toHaveBeenCalledWith('GitHub API call failed (network error), trying again in 30s.')
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  // a rate limit is a wait, never a red job and never a green one
  it.each([
    ['a 429', httpError(429, 'Too Many Requests')],
    ['a 403 that carries Retry-After', Object.assign(httpError(403, 'Forbidden'), { response: { headers: { 'retry-after': '90' } } })],
    ['a 403 with no request left', Object.assign(httpError(403, 'Forbidden'), { response: { headers: { 'x-ratelimit-remaining': '0' } } })],
    ['a 403 that says it is a rate limit', httpError(403, 'API rate limit exceeded for installation')]
  ])('waits longer, and goes green on the answer that follows, after %s', async (_name, limit) => {
    const run = await harness([limit, green])
    await run.start()
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.info).toHaveBeenCalledWith(`The local CI is green on ${SHA}.`)
    expect(run.delays).toHaveLength(1)
    expect(run.delays[0]).toBeGreaterThan(30000)
  })

  it('doubles the wait while the rate limit lasts, honours Retry-After when it asks for more, and never waits more than ten minutes', async () => {
    const limit = (seconds?: string) => Object.assign(httpError(429, 'Too Many Requests'), { response: { headers: seconds === undefined ? {} : { 'retry-after': seconds } } })
    const run = await harness([limit(), limit(), limit('400'), limit('9999'), green])
    await run.start()
    expect(run.delays).toEqual([60000, 120000, 400000, 600000])
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('starts the backoff over once a poll is answered', async () => {
    const limit = httpError(429, 'Too Many Requests')
    const run = await harness([limit, [], limit, green])
    await run.start()
    expect(run.delays).toEqual([60000, 30000, 60000])
  })

  it('times out when the rate limit never lifts, never going green', async () => {
    const run = await harness([httpError(429, 'Too Many Requests')])
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Timed out waiting for the local CI statuses'))
    expect(run.core.info).not.toHaveBeenCalledWith(`The local CI is green on ${SHA}.`)
  })

  it('logs one short line of an error whose body is a page', async () => {
    const run = await harness([httpError(404, `<html>\n<body>${'Not Found '.repeat(100)}</body>\n</html>`)])
    await run.start()
    const [message] = run.core.setFailed.mock.calls[0]
    expect(message).not.toContain('\n')
    expect(message.length).toBeLessThan(300)
  })

  it.each([
    ['no head commit', { REQUIRED_STATUSES: JSON.stringify(REQUIRED), HEAD_SHA: '' }],
    ['a head that is not a commit', { REQUIRED_STATUSES: JSON.stringify(REQUIRED), HEAD_SHA: 'main' }],
    ['no required status', { REQUIRED_STATUSES: '[]', HEAD_SHA: SHA }]
  ])('fails, asking GitHub nothing, with %s', async (_name, env) => {
    const run = await harness([green], env)
    await run.start()
    expect(run.core.setFailed).toHaveBeenCalledWith('Missing local CI statuses or head commit.')
    expect(run.github.paginate).not.toHaveBeenCalled()
  })
})
