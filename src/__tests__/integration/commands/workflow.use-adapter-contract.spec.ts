import { mkdir, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

const HOME_DIR = join(tmpdir(), `sf-wf-use-contract-home-${process.pid}`)

jest.mock('inquirer')
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: () => HOME_DIR
}))
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execSync: jest.fn(() => {
    throw new Error('gh unavailable in tests')
  }),
  // What the command starts gh with (#1556): a machine where gh is not installed
  execFileSync: jest.fn(() => {
    throw Object.assign(new Error('gh unavailable in tests'), { code: 'ENOENT' })
  })
}))

import { workflowCommand } from '../../../commands/workflow'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const PROJECT_URL = 'https://github.com/orgs/FakeOrg/projects/9'

function manifestFor(tool: string) {
  return {
    version: '1.0.0',
    structure: 'cli',
    projectName: 'acme',
    mainBranch: 'main',
    workflow: {
      tool,
      template: 'SaaSFoundry Solo',
      projectUrl: PROJECT_URL,
      workingBranch: 'main',
      prTargetBranch: 'main',
      statuses: [
        { name: 'Backlog', color: 'GRAY' },
        { name: 'In Progress', color: 'BLUE' },
        { name: 'AI Testing', color: 'PURPLE' },
        { name: 'In Review', color: 'PINK' },
        { name: 'Done', color: 'GREEN' }
      ],
      issueTypes: [{ name: 'sf-epic' }, { name: 'sf-story' }, { name: 'sf-task' }, { name: 'sf-issue' }]
    }
  }
}

/** Every file under a directory, by path, sorted. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async (entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)])))
  return nested.flat().sort()
}

/** A saved template (`~/.claude/workflows/<name>.json`, which the test points at a temporary home). */
async function saveTemplate(name: string, tool: string): Promise<void> {
  const dir = join(HOME_DIR, '.claude', 'workflows')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ name, tool, statuses: manifestFor(tool).workflow.statuses, workingBranch: 'main', prTargetBranch: 'main' }, null, 2))
}

// #1503 — a tool whose adapter declares no contract (no `capabilities` command: notion and linear today) is refused by every
// workflow script, so `sf workflow use` refuses it first and writes nothing: neither the manifest, nor the workflow skill, nor the history.
describe('sf workflow use and the adapter contract', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let exitSpy: jest.SpyInstance

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-wf-use-contract-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    await mkdir(HOME_DIR, { recursive: true })
    process.chdir(projectDir)

    jest.clearAllMocks()
    mockedPrompt.mockResolvedValue({ projectUrl: PROJECT_URL })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`)
    }) as never)
  })

  afterEach(async () => {
    exitSpy.mockRestore()
    errorSpy.mockRestore()
    logSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
    await rm(HOME_DIR, { recursive: true, force: true }).catch(() => {})
  })

  const errors = () => errorSpy.mock.calls.map((call) => String(call[0])).join('\n')

  it.each(['notion', 'linear'])('refuses the preset of a manifest that names %s, exits 1, and writes nothing', async (tool) => {
    const before = JSON.stringify(manifestFor(tool), null, 2)
    await writeFile('.saasfoundry.json', before)

    await expect(workflowCommand('use', 'saasfoundry')).rejects.toThrow('process.exit(1)')

    expect(errors()).toContain(`The ${tool} adapter declares no contract`)
    expect(errors()).toContain('Supported today: github-projects, jira')
    // The tool comes from the manifest, not from the preset: the message must not say the template names it
    expect(errors()).toContain(`The workflow tool of this project is ${tool}, which cannot be used yet.`)
    expect(errors()).not.toContain('Template "saasfoundry" names')
    expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
    expect(await readdir(projectDir)).toEqual(['.saasfoundry.json'])
    // no workflow history, no template: the home of the user holds no file
    expect(await filesUnder(HOME_DIR)).toEqual([])
  })

  it('refuses a saved template that names such a tool, and leaves the manifest of the project as it was', async () => {
    const before = JSON.stringify(manifestFor('github-projects'), null, 2)
    await writeFile('.saasfoundry.json', before)
    await saveTemplate('client-a-linear', 'linear')

    await expect(workflowCommand('use', 'client-a-linear')).rejects.toThrow('process.exit(1)')

    expect(errors()).toContain('Template "client-a-linear" names linear')
    expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
    expect(await readdir(projectDir)).toEqual(['.saasfoundry.json'])
    // nothing was added next to the template that was read: no workflow history
    expect(await filesUnder(HOME_DIR)).toEqual([join(HOME_DIR, '.claude', 'workflows', 'client-a-linear.json')])
  })

  it('refuses a template that writes the tool with a capital, names the known ones, and writes nothing', async () => {
    const before = JSON.stringify(manifestFor('github-projects'), null, 2)
    await writeFile('.saasfoundry.json', before)
    await saveTemplate('by-hand', 'Jira')

    await expect(workflowCommand('use', 'by-hand')).rejects.toThrow('process.exit(1)')

    expect(errors()).toContain('The known names are github-projects, jira, notion, linear, none')
    expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
    expect(await readdir(projectDir)).toEqual(['.saasfoundry.json'])
  })

  it('still applies a preset to a GitHub Projects manifest', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify(manifestFor('github-projects'), null, 2))

    await workflowCommand('use', 'saasfoundry')

    const manifest = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
    expect(manifest.workflow.tool).toBe('github-projects')
    expect(manifest.workflow.template).toBe('SaaSFoundry AI Workflow')
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('still applies a preset to a manifest with no workflow tool: none has no adapter to declare a contract', async () => {
    await writeFile('.saasfoundry.json', JSON.stringify({ ...manifestFor('none'), workflow: { ...manifestFor('none').workflow, projectUrl: '' } }, null, 2))

    await workflowCommand('use', 'solo')

    expect(errorSpy).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile('.saasfoundry.json', 'utf8')).workflow.tool).toBe('none')
  })
})
