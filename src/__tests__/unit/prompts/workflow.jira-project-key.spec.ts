import inquirer from 'inquirer'

jest.mock('inquirer')
// The prompts look for signed-in tools first: none here
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execFileSync: jest.fn(() => '') }))

import { isProjectKey, promptJiraChoice, promptJiraProjectKey } from '../../../prompts/jira-mapping.prompts'
import { promptWorkflowConfiguration } from '../../../prompts/workflow.prompts'
import { shownPurpose } from '../../../workflow/jira-mapping'
import type { JiraQuestion } from '../../../workflow/jira-proposal'

type Question = { name: string; message: string; default?: unknown; choices?: { name: string; value: string }[]; validate?: (input: string) => boolean | string }

const mockedPrompt = inquirer.prompt as unknown as jest.Mock
let asked: Question[]

beforeEach(() => {
  asked = []
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

/** Answers by the name of the question; anything else is refused by the test. */
function answering(answers: Record<string, unknown>): void {
  mockedPrompt.mockImplementation(async (questions: Question[]) => {
    asked.push(...questions)
    return Object.fromEntries(questions.map(({ name }) => [name, answers[name]]))
  })
}

// #1577 — the setup of a workflow has no project to map yet: it asks for no site and no key, and records the types there will be to map
describe('promptWorkflowConfiguration with Jira', () => {
  it.each(['solo', 'saasfoundry'] as const)('asks for no site, key or URL, and gives the statuses and the issue types of %s', async (preset) => {
    answering({ workingBranch: 'develop', prTargetBranch: '' })
    const { workflow } = await promptWorkflowConfiguration('acme', undefined, preset, 'jira')
    expect(asked.map(({ name }) => name)).toEqual(['workingBranch', 'prTargetBranch'])
    expect(JSON.parse(JSON.stringify(workflow))).not.toHaveProperty('projectUrl')
    expect(workflow).toMatchObject({ tool: 'jira', template: preset === 'solo' ? 'SaaSFoundry Solo' : 'SaaSFoundry AI Workflow' })
    expect(workflow.statuses).toHaveLength(preset === 'solo' ? 5 : 7)
    expect(workflow.issueTypes?.map(({ name }) => name)).toEqual(['sf-epic', 'sf-story', 'sf-task', 'sf-issue', 'sf-spike'])
  })
})

// #1575, AC-6 — the Jira prompt accepts what `workflow.ticketKey.projectKey` accepts
describe('the Jira project key question', () => {
  it.each(['PROJ', 'AB', 'ABC_1', 'A1'])('accepts %s', async (key) => {
    answering({ projectKey: key })
    expect(await promptJiraProjectKey('ABC')).toBe(key)
    expect(asked[0]).toMatchObject({ default: 'ABC' })
    expect(asked[0].validate?.(key)).toBe(true)
  })

  it.each(['A', '1ABC', 'abc', 'AB-C', '_AB', 'AB ', '', 'ATATT3XFFGF0'])('refuses %j and says what a key looks like', async (key) => {
    answering({ projectKey: 'PROJ' })
    await promptJiraProjectKey()
    expect(isProjectKey(key)).toBe(false)
    expect(asked[0].validate?.(key)).toContain('Not a project key')
  })
})

describe('the question for one status or type', () => {
  const question = (change: Partial<JiraQuestion> = {}): JiraQuestion => ({
    part: 'status',
    logical: 'Ready',
    choices: [
      { id: '2', label: '"Picked" (2), to do' },
      { id: '3', label: '"Doing" (3), in progress' }
    ],
    held: false,
    optional: false,
    expected: 'a status',
    ...change
  })

  it('selects the proposed entry, and says it is one', async () => {
    answering({ id: '3' })
    expect(await promptJiraChoice(question({ proposed: '3' }))).toBe('3')
    expect(asked[0]).toMatchObject({ default: '3', message: expect.stringContaining('proposed') })
    expect(asked[0].choices?.map(({ value }) => value)).toEqual(['2', '3'])
  })

  // #1632
  it('says what a type is for, when the workflow does', async () => {
    answering({ id: '2' })
    const task = { part: 'type', logical: 'sf-task' } as const
    await promptJiraChoice(question({ ...task, purpose: 'Delivers a technical action (refactor, infra, tooling)' }))
    await promptJiraChoice(question({ ...task, purpose: 'Technical work', proposed: '3' }))
    await promptJiraChoice(question(task))
    expect(asked.map(({ message }) => message)).toEqual([
      'Jira issue type for sf-task - Delivers a technical action (refactor, infra, tooling):',
      'Jira issue type for sf-task (proposed: the selected one) - Technical work:',
      'Jira issue type for sf-task:'
    ])
  })

  it.each<[string, unknown, string | undefined]>([
    ['on one line', '  Technical\n\twork ', 'Technical work'],
    ['whole, up to 100 characters', `${'word '.repeat(19)}words`, `${'word '.repeat(19)}words`],
    ['cut between two words after that', 'word '.repeat(40), `${'word '.repeat(19)}word…`],
    ['not with a control character', 'Technical\u001b[2J work', undefined],
    ['not with a character that turns the text', 'Technical \u202ework', undefined],
    ['not with a site', 'See your-domain.atlassian.net', undefined],
    ['not with an email', 'Ask me@example.org', undefined],
    ['not with what reads like a secret', `Use ${'x'.repeat(33)}`, undefined],
    ['not a part of a long word', 'x'.repeat(300), undefined],
    ['not when it is empty', ' \n', undefined],
    ['not when it is no text', { text: 'x' }, undefined],
    ['not when there is none', undefined, undefined]
  ])('shows the description of the manifest %s', (_case, description, shown) => {
    expect(shownPurpose(description)).toBe(shown)
  })

  it('cuts no site in two: what is left would pass', () => {
    for (let length = 60; length < 100; length++)
      expect(shownPurpose(`${'a '.repeat(length / 2)}your-domain.atlassian.net and more words after it, so that it is cut`) ?? '').not.toContain('your-domain')
  })

  it('with no proposal, selects no status, and asks again until one is chosen', async () => {
    const replies = ['', '', '2']
    mockedPrompt.mockImplementation(async (questions: Question[]) => {
      asked.push(...questions)
      return { id: replies.shift() }
    })
    expect(await promptJiraChoice(question())).toBe('2')
    expect(asked).toHaveLength(3)
    expect(asked[0].choices?.[0]).toEqual({ name: 'Choose one below', value: '' })
    expect(asked[0].default).toBe('')
  })

  it('lets a type the workflow can do without have none', async () => {
    answering({ id: '' })
    expect(await promptJiraChoice(question({ part: 'type', logical: 'sf-spike', optional: true, proposed: '2' }))).toBeUndefined()
    expect(asked[0].choices?.[0].name).toContain('None')
  })
})
