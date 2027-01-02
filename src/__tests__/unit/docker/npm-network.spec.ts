import { isNpmEnvironmentFailure, isTransientNpmNetworkError, NPM_ENVIRONMENT_FAILURE_MARKER, NPM_NETWORK_RETRY_ENV, withNpmNetworkRetry } from '../../../../tests/docker/lifecycle/npm-network'

// #908 — a registry reset failed the lifecycle lane, green on every rerun
describe('lifecycle npm network retry', () => {
  const reset = new Error('after-update api npm ci exited unsuccessfully (status=1).\nstderr:\nnpm error code ECONNRESET\nnpm error network aborted')

  it('recognises the transient network errors, and nothing else', () => {
    expect(isTransientNpmNetworkError(reset)).toBe(true)
    expect(isTransientNpmNetworkError(new Error('npm error code ETIMEDOUT'))).toBe(true)
    expect(isTransientNpmNetworkError(new Error('getaddrinfo EAI_AGAIN registry.npmjs.org'))).toBe(true)
    expect(isTransientNpmNetworkError(new Error('npm error code ERESOLVE could not resolve'))).toBe(false)
  })

  it('runs the command again after a network reset', async () => {
    const attempt = jest.fn().mockRejectedValueOnce(reset).mockResolvedValueOnce('ok')
    await expect(withNpmNetworkRetry(attempt)).resolves.toBe('ok')
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('fails at once on any other error, and after the last attempt on a network one', async () => {
    const other = jest.fn().mockRejectedValue(new Error('npm error code ERESOLVE'))
    await expect(withNpmNetworkRetry(other)).rejects.toThrow('ERESOLVE')
    expect(other).toHaveBeenCalledTimes(1)

    const always = jest.fn().mockRejectedValue(reset)
    await expect(withNpmNetworkRetry(always, 3)).rejects.toThrow('ECONNRESET')
    expect(always).toHaveBeenCalledTimes(3)
  })

  it('gives npm more fetch attempts than its default of 2', () => {
    expect(Number(NPM_NETWORK_RETRY_ENV.npm_config_fetch_retries)).toBeGreaterThan(2)
  })

  // #1198 — the lane reports a registry failure apart from a product one
  it('reads npm registry errors and the wrapper marker as environment failures, and nothing else', () => {
    expect(isNpmEnvironmentFailure('npm install (monorepo root) failed (exit 1).\nnpm error code ECONNRESET\nnpm error network aborted')).toBe(true)
    expect(isNpmEnvironmentFailure(`${NPM_ENVIRONMENT_FAILURE_MARKER}: npm install in /p did not finish within 600s`)).toBe(true)
    expect(isNpmEnvironmentFailure('creation api readiness probe failed: connect ETIMEDOUT 127.0.0.1:3500')).toBe(false)
    expect(isNpmEnvironmentFailure('npm error code ERESOLVE could not resolve')).toBe(false)
    expect(isNpmEnvironmentFailure('Lifecycle scenario new-monorepo reached its teardown reserve within the 1800s budget.')).toBe(false)
  })

  // #1644 — only the wrapper, which reads the project's package.json, can tell a publication from a wrong version
  it('reads an ETARGET as a product failure unless the wrapper marked it, and never runs a marked failure again', async () => {
    const etarget = 'npm error code ETARGET\nnpm error notarget No matching version found for @aws-sdk/core@^3.982.5.'
    expect(isNpmEnvironmentFailure(etarget)).toBe(false)
    expect(isNpmEnvironmentFailure(`${etarget}\n${NPM_ENVIRONMENT_FAILURE_MARKER}: npm ci in /p found no version matching @aws-sdk/core@^3.982.5`)).toBe(true)

    const marked = jest.fn().mockRejectedValue(new Error(`npm error code ECONNRESET\n${etarget}\n${NPM_ENVIRONMENT_FAILURE_MARKER}: npm ci in /p found no version`))
    await expect(withNpmNetworkRetry(marked)).rejects.toThrow('ETARGET')
    expect(marked).toHaveBeenCalledTimes(1)
  })

  // #1675 — the same holds for the file of a version npm lists and does not serve yet
  it('reads an E404 as a product failure unless the wrapper marked it', () => {
    const e404 = 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/watchpack/-/watchpack-2.9.3.tgz - Not found'
    expect(isNpmEnvironmentFailure(e404)).toBe(false)
    expect(isNpmEnvironmentFailure(`${e404}\n${NPM_ENVIRONMENT_FAILURE_MARKER}: npm ci in /p was refused the file of watchpack@2.9.3 (E404)`)).toBe(true)
  })
})
