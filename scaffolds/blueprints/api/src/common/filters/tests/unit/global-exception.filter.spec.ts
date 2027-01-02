import { ArgumentsHost, BadRequestException, HttpException, NotFoundException } from '@nestjs/common'

import { GlobalExceptionFilter } from '@common/filters/global-exception.filter'
import { Logger } from '@common/services/logger/logger.service'

const SECRET = 'S3cr3t-Value'

describe('GlobalExceptionFilter', () => {
  const logger = { error: jest.fn(), debug: jest.fn() }
  const filter = new GlobalExceptionFilter(logger as unknown as Logger)

  beforeEach(() => jest.clearAllMocks())

  const run = ({ body, query = {}, url = '/api/auth', exception = new BadRequestException('Nope') }: { body?: unknown; query?: unknown; url?: string; exception?: Error } = {}) => {
    const request = { body, query, url, originalUrl: url, path: url.split('?')[0], method: 'POST', headers: {} }
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    filter.catch(exception, { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ArgumentsHost)

    return { request, response, logs: JSON.stringify([logger.error.mock.calls, logger.debug.mock.calls]), details: logger.debug.mock.calls[0][0] as string }
  }

  it.each([
    'password',
    'confirmPassword',
    'resetPasswordToken',
    'confirmAccountToken',
    'invitationToken',
    'refreshToken',
    'clientSecret',
    'api_key',
    'X-API-Key',
    'Authorization',
    'creditCardNumber',
    'PASSWORD'
  ])('redacts %s in the body and in the query string', (name) => {
    const { logs } = run({ body: { [name]: SECRET }, query: { [name]: SECRET } })

    expect(logs).not.toContain(SECRET)
    expect(logs).toContain('***REDACTED***')
  })

  it('redacts at any depth, arrays included, and keeps the rest readable', () => {
    const body = { email: 'jane@example.com', users: [{ name: 'Jane', password: SECRET }], nested: { deeper: { invitationToken: SECRET } }, tokens: [SECRET] }

    const { logs, details } = run({ body, query: { filter: { secret: SECRET }, page: '2' } })

    expect(logs).not.toContain(SECRET)
    expect(details).toContain('"email":"jane@example.com"')
    expect(details).toContain('"name":"Jane"')
    expect(details).toContain('"page":"2"')
  })

  it('redacts a body sent as an array', () => {
    expect(run({ body: [{ password: SECRET }] }).logs).not.toContain(SECRET)
  })

  it('does not modify the request', () => {
    const body = { password: SECRET, nested: [{ token: SECRET }] }
    const query = { token: SECRET }

    run({ body, query })

    expect(body).toEqual({ password: SECRET, nested: [{ token: SECRET }] })
    expect(query).toEqual({ token: SECRET })
  })

  it.each([`/api/nope?resetPasswordToken=${SECRET}`, `/api/nope?page=1&token=${SECRET}`, `/api/nope?to%6Ben=${SECRET}`, `/api/nope?next=/reset?token=${SECRET}`, `/api/nope?token=a?${SECRET}`])(
    'redacts the URL quoted by the error of an unknown route: %s',
    (url) => {
      const { logs } = run({ url, exception: new NotFoundException(`Cannot GET ${url}`) })

      expect(logs).not.toContain(SECRET)
      expect(logs).toContain('Cannot GET /api/nope?')
    }
  )

  it('redacts a URL carried by a value of the body', () => {
    const { logs } = run({ body: { redirectUrl: `https://app.test/signin?confirmAccountToken=${SECRET}&lang=fr` } })

    expect(logs).not.toContain(SECRET)
    expect(logs).toContain('&lang=fr')
  })

  it('redacts the URL quoted by an unexpected error and its stack', () => {
    expect(run({ exception: new Error(`Request to /callback?token=${SECRET} failed`) }).logs).not.toContain(SECRET)
  })

  it.each([`{"password": ${SECRET}}`, `{"email":"jane@example.com","password":${SECRET}}`, SECRET])('does not log the input a JSON parse error quotes: %s', (input) => {
    let message = ''
    try {
      JSON.parse(input)
    } catch (error) {
      message = error.message
    }

    const { logs } = run({ exception: new BadRequestException(message) })

    expect(logs).not.toContain('S3cr3t')
  })

  it('stays fast on a hostile string', () => {
    const started = Date.now()

    run({ body: { note: ` is not valid JSON${'"'.repeat(100_000)}`, other: '"'.repeat(100_000), query: '?'.repeat(100_000) } })

    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('redacts a sensitive field of the response of an exception', () => {
    expect(run({ exception: new HttpException({ message: 'Expired', accessToken: SECRET }, 400) }).logs).not.toContain(SECRET)
  })

  it('handles circular and very deep values', () => {
    const circular: Record<string, unknown> = { password: SECRET }
    circular.self = circular
    let deep: Record<string, unknown> = { password: SECRET }
    for (let level = 0; level < 100_000; level++) deep = { deep }

    const { logs, response } = run({ body: { circular, deep } })

    expect(logs).not.toContain(SECRET)
    expect(logs).toContain('[Circular]')
    expect(logs).toContain('[Truncated]')
    expect(response.status).toHaveBeenCalledWith(400)
  })

  it('still answers with the original error when a value cannot be read', () => {
    const body = {
      get broken(): never {
        throw new Error('unreadable')
      }
    }

    const { details, response } = run({ body })

    expect(details).toContain('[Unloggable]')
    expect(response.status).toHaveBeenCalledWith(400)
  })

  it('keeps a request without a body loggable', () => {
    expect(run().details).toContain('Body: undefined')
  })
})
