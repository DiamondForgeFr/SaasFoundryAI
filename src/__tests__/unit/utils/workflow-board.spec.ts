import type { WorkflowConfig } from '../../../types'
import { assertBoardUrl, createBoardRefusal, isMissingBoard, missingBoardWarning, missingJiraSetup } from '../../../utils/workflow-board'
import { boardUrlOf, holdsJiraSite, siteHostPattern, withoutJiraSite } from '../../../workflow/jira-url'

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
    // A mapping that is there and does not hold is no missing one: `sf workflow validate` names its fault
    expect(missingJiraSetup({ tool: 'jira', jira: null, ticketKey } as never)).toEqual({ mapping: false, projectKey: false })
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
      'The Jira project is not set up: no Jira mapping (workflow.jira is missing). Jira cannot be used yet: this CLI cannot set up a Jira project.'
    )
    expect(missingBoardWarning({ tool: 'jira', jira })).toBe(
      'The Jira project is not set up: no Jira project key (workflow.ticketKey holds none). Set the project key with `sf workflow set-ticket-key <KEY>`.'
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

  it('is found in whatever shape it was written', () => {
    for (const projectUrl of ['your-domain.atlassian.net', 'PROJ', { url: JIRA_URL }, 1]) expect(holdsJiraSite({ tool: 'jira', projectUrl } as never)).toBe(true)
    expect(holdsJiraSite({ tool: 'jira', projectUrl: null } as never)).toBe(false)
  })

  it.each([
    'https://your-domain.atlassian.net/browse/PROJ',
    'HTTPS://Your-Domain.Atlassian.NET',
    'your-domain.atlassian.net',
    'your-domain.atlassian.net:443/browse/PROJ',
    ' //your-domain.atlassian.net./x',
    'https://someone:pw@your-domain.atlassian.net:8443?a=b'
  ])('%s is a board of no tool, compared on its host', (projectUrl) => {
    for (const tool of ['github-projects', 'notion', 'linear', 'none', 'Jira', undefined]) {
      expect(boardUrlOf({ tool, projectUrl } as never)).toBeUndefined()
      expect(withoutJiraSite({ tool, projectUrl } as never)).toEqual({ tool })
    }
  })

  it.each([
    GITHUB_URL,
    'https://example.test/your-domain.atlassian.net',
    'https://example.test/?at=me@your-domain.atlassian.net',
    'https://notatlassian.net/x',
    'https://atlassian.net.example.test/x',
    ''
  ])('%s is returned as it is', (projectUrl) => {
    const workflow: WorkflowConfig = { tool: 'linear', projectUrl }
    expect(boardUrlOf(workflow)).toBe(projectUrl)
    expect(withoutJiraSite(workflow)).toBe(workflow)
    expect(withoutJiraSite({ tool: 'github-projects', projectUrl }).projectUrl).toBe(projectUrl)
  })

  it.each(['https://jira.example.com/browse/PROJ', 'https://github.com@jira.example.com/browse/PROJ', 'jira.example.com', 'https://github.com.example.com/orgs/x/projects/1'])(
    '%s is no board of GitHub Projects, which are on github.com: it may be a Jira site of another name',
    (projectUrl) => {
      expect(boardUrlOf({ tool: 'github-projects', projectUrl })).toBeUndefined()
    }
  )

  it('gives what finds its host in a text, and a host of one word is found only as an address', () => {
    const finds = (url: string, text: string): boolean | undefined => siteHostPattern(url)?.test(text)
    expect(finds('http://jira:8080/browse/ABC', 'http://me@JIRA/x')).toBe(true)
    expect(finds('http://jira:8080/browse/ABC', '- **Tool**: jira')).toBe(false)
    expect(finds('https://your-domain.atlassian.net./x', 'on your-domain.atlassian.net.')).toBe(true)
    // An address encoded in the query of another one
    expect(finds(JIRA_URL, 'https://example.test/?to=https%3A%2F%2Fyour-domain.atlassian.net%2Fbrowse%2FPROJ')).toBe(true)
    expect(finds('http://jira:8080/browse/ABC', 'https://example.test/?to=http%3a%2f%2fjira%3A8080')).toBe(true)
    expect([siteHostPattern(GITHUB_URL), siteHostPattern('')]).toEqual([undefined, undefined])
  })

  it('is left out of a copy, and the block it was read from is not changed', () => {
    const workflow: WorkflowConfig = { tool: 'jira', projectUrl: JIRA_URL, ticketKey }
    expect(withoutJiraSite(workflow)).toEqual({ tool: 'jira', ticketKey })
    expect(workflow.projectUrl).toBe(JIRA_URL)
    const github: WorkflowConfig = { tool: 'github-projects', projectUrl: GITHUB_URL }
    expect(withoutJiraSite(github)).toBe(github)
  })
})
