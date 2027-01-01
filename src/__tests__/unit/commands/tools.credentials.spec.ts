import { chmod, mkdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'

import { toolsCommand } from '../../../commands/tools'
import * as prompts from '../../../prompts/skills.prompts'

// FR-BRD-002 — what `sf tools add` writes, and what `sf tools use jira` records. The home is a scratch directory, and
// every value is a placeholder: no real credentials folder is read or written.
jest.mock('os', () => {
  const actual = jest.requireActual<typeof import('os')>('os')
  return { ...actual, homedir: () => `${actual.tmpdir()}/sf-tools-credentials-${process.pid}` }
})
jest.mock('../../../prompts/skills.prompts')

const mocked = jest.mocked(prompts)
const HOME = `${jest.requireActual<typeof import('os')>('os').tmpdir()}/sf-tools-credentials-${process.pid}`
const fileOf = (tool: string, account: string) => join(HOME, '.claude/credentials', tool, `${account}.env`)

const atlassian = {
  atlassianEmail: 'dev@example.com',
  atlassianApiToken: 'dummy-token-not-a-secret',
  atlassianTokenKind: 'scoped' as const,
  atlassianSite: 'placeholder-site.atlassian.net',
  atlassianCloudId: '00000000-0000-4000-8000-000000000000'
}

describe('sf tools credentials (FR-BRD-002)', () => {
  let logs: string[]
  let previousCwd: string
  let previousUmask: number

  beforeEach(async () => {
    await mkdir(HOME, { recursive: true })
    previousCwd = process.cwd()
    previousUmask = process.umask(0o022)
    logs = []
    jest.spyOn(console, 'log').mockImplementation((...args) => void logs.push(args.join(' ')))
    jest.spyOn(console, 'error').mockImplementation((...args) => void logs.push(args.join(' ')))
    jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`)
    })
    mocked.promptAtlassianAccount.mockResolvedValue(atlassian)
    mocked.promptNotionCredentials.mockResolvedValue({ notionApiToken: 'dummy-notion', notionApiVersion: '2022-06-28' })
    mocked.promptFigmaCredentials.mockResolvedValue({ figmaApiToken: 'dummy-figma' })
  })

  afterEach(async () => {
    process.chdir(previousCwd)
    process.umask(previousUmask)
    jest.restoreAllMocks()
    mocked.promptAtlassianAccount.mockReset()
    await rm(HOME, { recursive: true, force: true })
  })

  it.each([
    ['atlassian', ['ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_TOKEN_KIND', 'ATLASSIAN_SITE', 'ATLASSIAN_CLOUD_ID']],
    ['notion', ['NOTION_API_TOKEN', 'NOTION_API_VERSION']],
    ['figma', ['FIGMA_API_TOKEN']]
  ])('writes a %s entry 0600, under the names its readers use', async (tool, keys) => {
    await toolsCommand('add', tool, 'acme')

    expect((await stat(fileOf(tool, 'acme'))).mode & 0o777).toBe(0o600)
    const lines = (await readFile(fileOf(tool, 'acme'), 'utf8')).trim().split('\n')
    expect(lines.map((line) => line.split('=')[0])).toEqual(keys)
    expect(logs.join('\n')).not.toContain('dummy-')
  })

  it('writes 0600 whatever the umask', async () => {
    await mkdir(join(HOME, '.claude/credentials/atlassian'), { recursive: true })
    process.umask(0o277)

    await toolsCommand('add', 'atlassian', 'acme')

    expect((await stat(fileOf('atlassian', 'acme'))).mode & 0o777).toBe(0o600)
  })

  it.each(['dev@example.com', '../escape', 'a.b'])('refuses %s as an atlassian account, before asking anything', async (account) => {
    await expect(toolsCommand('add', 'atlassian', account)).rejects.toThrow('process.exit(1)')

    expect(mocked.promptAtlassianAccount).not.toHaveBeenCalled()
    expect(logs.join('\n')).toContain('an email is refused')
  })

  it('writes no entry for a value holding a control character, and does not print it', async () => {
    mocked.promptAtlassianAccount.mockResolvedValue({ ...atlassian, atlassianApiToken: 'dummy\nATLASSIAN_SITE=elsewhere.example.com' })

    await expect(toolsCommand('add', 'atlassian', 'acme')).rejects.toThrow('process.exit(1)')

    await expect(stat(fileOf('atlassian', 'acme'))).rejects.toThrow()
    expect(logs.join('\n')).not.toContain('elsewhere')
  })

  it.each(['atlassian', 'notion', 'figma'])('says how to replace an existing %s entry, which an earlier version may have written', async (tool) => {
    await mkdir(join(HOME, '.claude/credentials', tool), { recursive: true })
    await writeFile(fileOf(tool, 'acme'), 'OLDNAME=dummy\n')

    await toolsCommand('add', tool, 'acme')

    expect(logs.join('\n')).toContain('an earlier version')
    expect(logs.join('\n')).toContain(`delete the file, then run: sf tools add ${tool} acme`)
    expect(await readFile(fileOf(tool, 'acme'), 'utf8')).toBe('OLDNAME=dummy\n')
  })

  it('refuses an email as the atlassian account of a project', async () => {
    await expect(toolsCommand('use', 'atlassian', 'dev@example.com')).rejects.toThrow('process.exit(1)')

    expect(logs.join('\n')).toContain('an email is refused')
    expect(logs.join('\n')).not.toContain('dev@example.com')
  })

  it('records an atlassian account as skillsAccounts.jira', async () => {
    await mkdir(join(HOME, '.claude/credentials/atlassian'), { recursive: true })
    await writeFile(fileOf('atlassian', 'acme'), 'ATLASSIAN_EMAIL=dev@example.com\n')
    await chmod(fileOf('atlassian', 'acme'), 0o600)
    const project = join(HOME, 'project')
    await mkdir(project)
    await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ projectName: 'demo' }))
    process.chdir(project)

    await toolsCommand('use', 'jira', 'acme')

    expect(JSON.parse(await readFile(join(project, '.saasfoundry.json'), 'utf8')).skillsAccounts).toEqual({ jira: 'acme' })
  })

  it('refuses an email as the jira account', async () => {
    await expect(toolsCommand('use', 'jira', 'dev@example.com')).rejects.toThrow('process.exit(1)')

    expect(logs.join('\n')).toContain('an email is refused')
    expect(logs.join('\n')).not.toContain('dev@example.com')
  })
})
