import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

const HOME_DIR = join(tmpdir(), `sf-wf-picker-home-${process.pid}`)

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
  execFileSync: jest.fn(() => {
    throw new Error('gh unavailable in tests')
  })
}))

import { promptWorkflowConfiguration } from '../../../prompts/workflow.prompts'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const STATUSES = [
  { name: 'Backlog', color: 'GRAY' },
  { name: 'In Progress', color: 'BLUE' },
  { name: 'Done', color: 'GREEN' }
]

interface Question {
  name: string
  choices?: { name: string; value: unknown; disabled?: string }[]
}

/** A saved template (`~/.claude/workflows/<name>.json`, which the test points at a temporary home). */
async function saveTemplate(name: string, tool: string): Promise<void> {
  const dir = join(HOME_DIR, '.claude', 'workflows')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ name, tool, statuses: STATUSES, workingBranch: 'main', prTargetBranch: 'main' }, null, 2))
}

// #1503 — a saved template that names a tracker whose adapter declares no contract is listed and cannot be picked. When none of the
// saved templates can be, a picker of disabled choices has nothing to return (inquirer reads `undefined.value` when Enter is pressed),
// so the question is not asked and the way on is a new workflow.
describe('the saved-template picker of the workflow setup and the adapter contract', () => {
  let logSpy: jest.SpyInstance
  let asked: Question[]

  beforeEach(async () => {
    await rm(HOME_DIR, { recursive: true, force: true }).catch(() => {})
    await mkdir(HOME_DIR, { recursive: true })
    jest.clearAllMocks()
    asked = []
    // Records every question, and stops the flow at the first one that is not the choice of a template
    mockedPrompt.mockImplementation(async (questions: Question[]) => {
      asked.push(...questions)
      const [question] = questions
      if (question.name === 'useExisting') return { useExisting: true }
      if (question.name === 'selectedWorkflow') return { selectedWorkflow: 'client-gh' }
      throw new Error(`stopped at ${question.name}`)
    })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(async () => {
    logSpy.mockRestore()
    await rm(HOME_DIR, { recursive: true, force: true }).catch(() => {})
  })

  const said = () => logSpy.mock.calls.map((call) => String(call[0])).join('\n')

  it('does not show a picker of disabled choices when every saved template names an unsupported tracker: it goes to a new workflow', async () => {
    await saveTemplate('client-a-linear', 'linear')
    await saveTemplate('client-b-notion', 'notion')

    await expect(promptWorkflowConfiguration('acme')).rejects.toThrow('stopped at tool')

    expect(asked.map((question) => question.name)).toEqual(['tool'])
    expect(said()).toContain('client-a-linear')
    expect(said()).toContain('cannot be used: linear has no adapter contract yet')
    expect(said()).toContain('None of these templates can be used yet, so a new workflow is created instead.')
  })

  it('offers the saved templates when one of them can be used, the others listed and disabled', async () => {
    await saveTemplate('client-a-linear', 'linear')
    await saveTemplate('client-gh', 'github-projects')

    await promptWorkflowConfiguration('acme').catch(() => undefined)

    expect(asked.slice(0, 2).map((question) => question.name)).toEqual(['useExisting', 'selectedWorkflow'])
    const picker = asked.find((question) => question.name === 'selectedWorkflow')
    expect(picker?.choices?.map((choice) => [choice.value, Boolean(choice.disabled)])).toEqual(
      expect.arrayContaining([
        ['client-a-linear', true],
        ['client-gh', false]
      ])
    )
    expect(said()).not.toContain('None of these templates can be used yet')
  })

  it('goes straight to the choice of a tool when no template is saved, as it always did', async () => {
    await expect(promptWorkflowConfiguration('acme')).rejects.toThrow('stopped at tool')

    expect(asked.map((question) => question.name)).toEqual(['tool'])
  })
})
