import inquirer from 'inquirer'

jest.mock('inquirer')
// The prompts look for signed-in tools first: none here
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execFileSync: jest.fn(() => '') }))
// The Jira adapter declares no contract yet, so the prompts refuse the tool before asking its questions
jest.mock('../../../utils/board-adapter-contract', () => ({ ...jest.requireActual('../../../utils/board-adapter-contract'), boardToolRefusal: () => undefined }))

import { promptWorkflowConfiguration } from '../../../prompts/workflow.prompts'

type Question = { name: string; validate?: (input: string) => boolean | string }

const mockedPrompt = inquirer.prompt as unknown as jest.Mock
const ASKED = new Error('the Jira questions were asked')

// #1575, AC-6 — the Jira prompt accepts what `workflow.ticketKey.projectKey` accepts
describe('the Jira project key question', () => {
  let logSpy: jest.SpyInstance
  let validate: (input: string) => boolean | string

  beforeAll(async () => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    mockedPrompt.mockImplementation(async (questions: Question[]) => {
      const key = questions.find((question) => question.name === 'projectKey')
      if (!key?.validate) return { useExisting: false }
      validate = key.validate
      throw ASKED
    })
    await expect(promptWorkflowConfiguration('acme', undefined, undefined, 'jira')).rejects.toBe(ASKED)
  })

  afterAll(() => logSpy.mockRestore())

  it.each(['PROJ', 'AB', 'ABC_1', 'A1'])('accepts %s', (key) => {
    expect(validate(key)).toBe(true)
  })

  it.each(['A', '1ABC', 'abc', 'AB-C', '_AB', 'AB ', ''])('refuses %j and says what a key looks like', (key) => {
    expect(validate(key)).toContain('Invalid project key')
  })
})
