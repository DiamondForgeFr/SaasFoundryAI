import type { WorkflowConfig } from '../../../types'
import { assertBoardUrl, createBoardRefusal, isMissingBoard, missingBoardWarning } from '../../../utils/workflow-board'
import { boardUrlOf, holdsJiraSite, withoutJiraSite } from '../../../workflow/jira-url'

const JIRA_URL = 'https://your-domain.atlassian.net/browse/PROJ'
const GITHUB_URL = 'https://github.com/orgs/FakeOrg/projects/9'
const jira = { statuses: {}, types: {}, subtaskType: { id: '1' } }
const ticketKey = { style: 'key', projectKey: 'PROJ' } as const

describe('the board of a workflow (#1577)', () => {
  it('is missing for Jira without a mapping or without a key, whatever URL the manifest holds', () => {
    expect(isMissingBoard({ tool: 'jira', jira, ticketKey })).toBe(false)
    expect(isMissingBoard({ tool: 'jira', projectUrl: JIRA_URL })).toBe(true)
    expect(isMissingBoard({ tool: 'jira', projectUrl: JIRA_URL, jira })).toBe(true)
    expect(isMissingBoard({ tool: 'jira', projectUrl: JIRA_URL, ticketKey })).toBe(true)
  })

  it('is missing for the other tools without a URL, and never for none', () => {
    for (const tool of ['github-projects', 'notion', 'linear'] as const) {
      expect(isMissingBoard({ tool })).toBe(true)
      expect(isMissingBoard({ tool, projectUrl: 'x' })).toBe(false)
    }
    expect(isMissingBoard({ tool: 'none' })).toBe(false)
    expect(isMissingBoard(undefined)).toBe(false)
  })

  it('is warned about in the words of its tool', () => {
    expect(missingBoardWarning({ tool: 'github-projects', template: 'SaaSFoundry Solo' })).toBe(
      'No github-projects board attached: the workflow scripts refuse ticket commands until one is. Attach a board with `sf workflow use solo --project-url <url>`, or create one with `sf workflow use solo --create-board`.'
    )
    expect(missingBoardWarning({ tool: 'notion' })).toBe(
      'No notion board attached: the workflow scripts refuse ticket commands until one is. Attach the board with `sf workflow use <template> --project-url <url>`.'
    )
    expect(missingBoardWarning({ tool: 'jira', projectUrl: JIRA_URL, ticketKey, template: 'SaaSFoundry Solo' })).toBe(
      'The Jira project is not set up: no Jira mapping (workflow.jira is missing). Run `sf workflow use solo`.'
    )
    expect(missingBoardWarning({ tool: 'jira', jira, ticketKey })).toBeUndefined()
  })

  it('takes a URL for every tool but Jira, whose refusal does not repeat it', () => {
    expect(assertBoardUrl('github-projects', ` ${GITHUB_URL} `)).toBe(GITHUB_URL)
    expect(assertBoardUrl('notion', 'https://example.test/board')).toBe('https://example.test/board')
    expect(() => assertBoardUrl('github-projects', 'https://github.com/acme/app')).toThrow('"https://github.com/acme/app" is not a GitHub Projects URL')
    let message = ''
    try {
      assertBoardUrl('jira', JIRA_URL)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('a Jira project is not attached by its URL')
    expect(message).not.toContain('your-domain')
  })

  it('is created for GitHub Projects only, and Jira is not sent to --project-url', () => {
    expect(createBoardRefusal('notion')).toBe('--create-board creates a GitHub Projects board, not a notion one: pass --project-url <url>.')
    expect(createBoardRefusal('jira')).not.toContain('--project-url')
  })
})

describe('the URL of a Jira manifest (#1577)', () => {
  it('is read as a site, never as a board, and only for Jira', () => {
    expect(boardUrlOf({ tool: 'jira', projectUrl: JIRA_URL })).toBeUndefined()
    expect(boardUrlOf({ tool: 'github-projects', projectUrl: GITHUB_URL })).toBe(GITHUB_URL)
    expect(boardUrlOf(undefined)).toBeUndefined()
    expect([holdsJiraSite({ tool: 'jira', projectUrl: JIRA_URL }), holdsJiraSite({ tool: 'jira', projectUrl: '' }), holdsJiraSite({ tool: 'jira' })]).toEqual([true, false, false])
    expect([holdsJiraSite({ tool: 'github-projects', projectUrl: GITHUB_URL }), holdsJiraSite(undefined)]).toEqual([false, false])
  })

  it('is left out of a copy, and the block it was read from is not changed', () => {
    const workflow: WorkflowConfig = { tool: 'jira', projectUrl: JIRA_URL, ticketKey }
    expect(withoutJiraSite(workflow)).toEqual({ tool: 'jira', ticketKey })
    expect(workflow.projectUrl).toBe(JIRA_URL)
    const github: WorkflowConfig = { tool: 'github-projects', projectUrl: GITHUB_URL }
    expect(withoutJiraSite(github)).toBe(github)
  })
})
