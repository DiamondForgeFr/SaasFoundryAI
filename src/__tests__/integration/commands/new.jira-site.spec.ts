import { mkdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { stripVTControlCharacters } from 'util'

const execSync = jest.fn()
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execSync: (...args: unknown[]) => execSync(...args) }))
jest.mock('../../../config-engine/session', () => ({ ...jest.requireActual('../../../config-engine/session'), runConfigSession: jest.fn() }))
jest.mock('../../../utils', () => ({ ...jest.requireActual('../../../utils'), checkNodeVersion: jest.fn(), computeFileHashes: jest.fn().mockResolvedValue({}) }))
jest.mock('../../../renderers/technical-stack.renderer', () => ({ renderTechnicalStack: jest.fn() }))
jest.mock('../../../installers/harness-provisioning', () => ({ ...jest.requireActual('../../../installers/harness-provisioning'), provisionWorkflowLabels: jest.fn(() => []) }))
jest.mock('../../../installers/skills.installer', () => ({ ...jest.requireActual('../../../installers/skills.installer'), installSkills: jest.fn() }))
jest.mock('../../../runners/s3.runner', () => ({ initAndStartS3: jest.fn() }))
jest.mock('ora', () => () => ({ start: () => ({ text: '', succeed: jest.fn(), fail: jest.fn() }) }))
jest.mock('terminal-link', () => ({ __esModule: true, default: (text: string) => text }))

import { newCommand } from '../../../commands/new'
import { runConfigSession } from '../../../config-engine/session'

const session = runConfigSession as unknown as jest.Mock
const GITHUB_URL = 'https://github.com/orgs/FakeOrg/projects/9'

/**
 * The end of `sf new` opens the board and prints its address. A Jira project has none (#1577), even when the configuration holds one: the question that
 * writes it goes with the prompt of FR-BRD-003, and nothing after it may show the site.
 */
describe('sf new and the board address', () => {
  let tempDir: string
  let originalCwd: string
  let lines: string[]
  let spies: jest.SpyInstance[]

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-new-jira-site-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(tempDir, { recursive: true })
    process.chdir(tempDir)
    execSync.mockReset()
    lines = []
    // The local CI sets FORCE_COLOR, which chalk honours: the specs read the text without its escape codes
    const print = (...parts: unknown[]) => void lines.push(stripVTControlCharacters(parts.join(' ')))
    spies = (['log', 'warn', 'error'] as const).map((method) => jest.spyOn(console, method).mockImplementation(print))
  })

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore()
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  /** An interactive run whose services start and whose apps do not: the one that opens the board. */
  async function create(workflow: Record<string, unknown>): Promise<{ text: string; opened: string }> {
    session.mockResolvedValue({
      config: {
        profile: 'full',
        projectName: 'acme',
        projectDescription: 'd',
        isMonorepo: true,
        mainBranch: 'main',
        setupRepo: 'local',
        dbSetup: 'manual',
        s3Setup: 'docker',
        emailService: 'none',
        includeAnalytics: false,
        workflow: { template: 'SaaSFoundry Solo', workingBranch: 'develop', prTargetBranch: 'develop', statuses: [{ name: 'Backlog' }], ...workflow }
      }
    })
    await newCommand({ startServices: true, startApps: 'none' })
    return { text: lines.join('\n'), opened: execSync.mock.calls.flat().join('\n') }
  }

  it('neither opens nor prints the site of a Jira project, and says what the project lacks', async () => {
    const { text, opened } = await create({ tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/PROJ' })

    expect(text).toContain('Your Project URLs')
    expect(text + opened).not.toContain('your-domain')
    expect(text).not.toMatch(/Project Board|GitHub Project/)
    expect(text).toContain(
      'The Jira project is not set up: no Jira mapping (workflow.jira is missing) and no Jira project key (workflow.ticketKey holds none). Set the project key with `sf workflow set-ticket-key <KEY>`. Run `sf workflow use solo`.'
    )
  })

  it('does not print the site when a browser cannot be opened', async () => {
    execSync.mockImplementation(() => {
      throw new Error('no browser')
    })
    expect((await create({ tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/PROJ' })).text).not.toContain('your-domain')
  })

  it('opens and prints the board of a GitHub Projects project, as before', async () => {
    const { text, opened } = await create({ tool: 'github-projects', projectUrl: GITHUB_URL })

    expect(opened).toContain(`"${GITHUB_URL}?layout=board"`)
    expect(text).toContain('Opening GitHub Project board in browser...')
    expect(text).toMatch(new RegExp(`Project Board:?\\s+${GITHUB_URL}\\?layout=board`))
    expect(text).not.toContain('board attached')
  })
})
