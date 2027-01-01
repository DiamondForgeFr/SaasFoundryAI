import inquirer from 'inquirer'

import { promptAtlassianAccount } from '../../../prompts/skills.prompts'
import { atlassianSiteHost } from '../../../tools/atlassian-site'

// FR-BRD-002 — `sf tools add atlassian`: the token kind, and the cloud id read from the site. Nothing leaves the
// machine: inquirer, the browser and `fetch` are stubs.
jest.mock('inquirer', () => ({ prompt: jest.fn() }))
jest.mock('child_process', () => ({ exec: jest.fn((_command: string, done: (error: null, result: object) => void) => done(null, {})) }))

const prompt = inquirer.prompt as unknown as jest.Mock
const CLOUD = '00000000-0000-4000-8000-000000000000'

describe('atlassianSiteHost', () => {
  it.each(['placeholder-site', 'placeholder-site.atlassian.net', 'https://Placeholder-Site.atlassian.net/'])('reads %s as the Jira Cloud host', (input) => {
    expect(atlassianSiteHost(input)).toBe('placeholder-site.atlassian.net')
  })

  it.each([
    '',
    'http://placeholder-site.atlassian.net',
    'elsewhere.example.com',
    'x.atlassian.net.example.com',
    'x.atlassian.net/p',
    'x.atlassian.net:8443',
    'u@elsewhere.example.com',
    'a b',
    'x\n.atlassian.net'
  ])('refuses %j', (input) => {
    expect(atlassianSiteHost(input)).toBeUndefined()
  })
})

describe('promptAtlassianAccount', () => {
  let answers: Record<string, unknown>
  let asked: { name: string; type: string; validate?: (input: string) => unknown }[]
  let fetchMock: jest.SpyInstance

  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    answers = { ready: true, atlassianEmail: 'dev@example.com', atlassianApiToken: 'dummy-token', atlassianTokenKind: 'scoped', atlassianSite: 'placeholder-site', atlassianCloudId: 'typed-cloud-id' }
    asked = []
    prompt.mockReset()
    prompt.mockImplementation(async (questions: typeof asked) => {
      asked.push(...questions)
      return Object.fromEntries(questions.map((question) => [question.name, answers[question.name]]))
    })
    fetchMock = jest.spyOn(global, 'fetch')
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const ask = async () => {
    const pending = promptAtlassianAccount()
    await jest.advanceTimersByTimeAsync(3000)
    return pending
  }

  it('reads the cloud id from the site, with no credentials and no redirect, and stores the bare host', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ cloudId: CLOUD })))

    await expect(ask()).resolves.toEqual({
      atlassianEmail: 'dev@example.com',
      atlassianApiToken: 'dummy-token',
      atlassianTokenKind: 'scoped',
      atlassianSite: 'placeholder-site.atlassian.net',
      atlassianCloudId: CLOUD
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://placeholder-site.atlassian.net/_edge/tenant_info')
    expect(init).toMatchObject({ redirect: 'error' })
    expect(init.headers).toBeUndefined()
    expect(asked.map((question) => question.name)).not.toContain('atlassianCloudId')
  })

  it('never shows the token while it is typed', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ cloudId: CLOUD })))

    await ask()

    expect(asked.find((question) => question.name === 'atlassianApiToken')?.type).toBe('password')
  })

  it('accepts only a cloud id that can go into a URL', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')))

    await ask()

    const validate = asked.find((question) => question.name === 'atlassianCloudId')?.validate
    expect(validate?.(CLOUD)).toBe(true)
    for (const odd of ['', 'a/b', '../x', 'a b']) expect(validate?.(odd)).not.toBe(true)
  })

  it.each([
    ['cannot be reached', () => Promise.reject(new Error('getaddrinfo ENOTFOUND placeholder-site.atlassian.net'))],
    ['answers something else', () => Promise.resolve(new Response('<html></html>'))],
    ['answers an odd id', () => Promise.resolve(new Response(JSON.stringify({ cloudId: 'a/b\nc' })))]
  ])('asks for the cloud id when the site %s', async (_case, reply) => {
    fetchMock.mockImplementation(reply)

    await expect(ask()).resolves.toMatchObject({ atlassianCloudId: 'typed-cloud-id' })

    expect(jest.mocked(console.log).mock.calls.join('\n')).not.toContain('placeholder-site')
  })
})
