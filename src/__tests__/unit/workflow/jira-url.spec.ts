import { jiraKeyFromUrl, legacyJiraUrl } from '../../../workflow/jira-url'

// FR-BRD-003 (#1577), AC-8 and TC-BRD-013: the project key of an older Jira manifest. Every row of the migration table is here; migration 007 applies it.
const SITE = 'https://your-domain.atlassian.net'
const manifest = (projectUrl: unknown, workflow: object = {}) => ({ workflow: { tool: 'jira', projectUrl, ...workflow } })

const WITH_KEY: [string, string][] = [
  ['the URL of the old prompt', `${SITE}/browse/ABC`],
  ['a trailing slash', `${SITE}/browse/ABC/`],
  ['a query', `${SITE}/browse/ABC?filter=1&next=/browse/XYZ`],
  ['a fragment', `${SITE}/browse/ABC#/browse/XYZ`],
  ['spaces around', `  ${SITE}/browse/ABC\n`],
  ['a ticket', `${SITE}/browse/ABC-12`],
  ['a team-managed board', `${SITE}/jira/software/projects/ABC/boards/1`],
  ['a company-managed board', `${SITE}/jira/software/c/projects/ABC/boards/1`],
  ['a business project', `${SITE}/jira/core/projects/ABC/board`],
  ['a project page', `${SITE}/projects/ABC`],
  ['a URL given as the domain', 'https://https://your-domain.atlassian.net//browse/ABC'],
  ['a board given as the domain, of the same project', `https://${SITE}/jira/software/projects/ABC/boards/1/browse/ABC`],
  ['a site under a path and a port', 'http://jira.example.com:8080/jira/browse/ABC'],
  ['a user name before the host', 'https://github.com@your-domain.atlassian.net/browse/ABC']
]

const WITHOUT_KEY: [string, string][] = [
  ['a lowercase key', `${SITE}/browse/abc`],
  ['a one-letter key', `${SITE}/browse/A`],
  ['a key that starts with a digit', `${SITE}/browse/1ABC`],
  ['a dashboard', `${SITE}/jira/dashboards/1`],
  ['a key in the query', `${SITE}/secure/RapidBoard.jspa?projectKey=ABC`],
  ['a key after the query', `${SITE}/jira?a=1/browse/ABC`],
  ['the site alone', SITE],
  ['the site and a slash', `${SITE}/`],
  ['nothing after the segment', `${SITE}/browse/`],
  ['a segment that only holds the word', `${SITE}/browsers/ABC`],
  ['the word in another case', `${SITE}/Browse/ABC`],
  ['a key inside a longer segment', `${SITE}/browse/ABC.html`],
  ['an encoded key', `${SITE}/browse/%41BC`],
  ['a ticket number with a leading zero', `${SITE}/browse/ABC-012`],
  ['a ticket as a project', `${SITE}/projects/ABC-12`],
  ['a project of Bitbucket', 'https://bitbucket.example.com/projects/ABC/repos/app/browse'],
  ['the list of its repositories', 'https://bitbucket.example.com/projects/ABC/repos'],
  ['two projects', `https://${SITE}/jira/software/projects/OLD/boards/1/browse/ABC`],
  ['a key and a segment that holds none', `${SITE}/projects/abc/browse/ABC`],
  ['the word as the host', 'https://browse/ABC'],
  ['no scheme', 'your-domain.atlassian.net/browse/ABC'],
  ['another scheme', 'ftp://your-domain.atlassian.net/browse/ABC'],
  ['a word', 'ABC'],
  ['a GitHub project', 'https://github.com/orgs/acme/projects/3'],
  ['a GitHub path that looks like one of Jira', 'https://github.com/browse/ABC'],
  ['the same given as the domain', 'https://https://github.com/browse/ABC'],
  ['the same in capitals, with a port', 'https://www.GitHub.com:443/browse/ABC']
]

describe('jiraKeyFromUrl', () => {
  it.each(WITH_KEY)('reads the key: %s', (_name, url) => expect(jiraKeyFromUrl(url.trim())).toBe('ABC'))
  it.each(WITHOUT_KEY)('reads none: %s', (_name, url) => expect(jiraKeyFromUrl(url)).toBeUndefined())

  it('keeps digits and _ of a key, a number after a dash excepted', () => {
    expect(jiraKeyFromUrl(`${SITE}/browse/A1_B2-34`)).toBe('A1_B2')
  })
})

describe('legacyJiraUrl', () => {
  it.each(WITH_KEY)('removes the URL and gives its key: %s', (_name, url) => {
    expect(legacyJiraUrl(manifest(url))).toEqual({ action: 'remove', projectKey: 'ABC' })
    expect(legacyJiraUrl(manifest(url, { ticketKey: null }))).toEqual({ action: 'remove', projectKey: 'ABC' })
  })

  it.each(WITH_KEY)('removes the URL and nothing more when ticketKey already says that key: %s', (_name, url) => {
    expect(legacyJiraUrl(manifest(url, { ticketKey: { style: 'key', projectKey: 'ABC' } }))).toEqual({ action: 'remove' })
  })

  it.each([
    ['another key', { style: 'key', projectKey: 'XYZ' }],
    ['numbers', { style: 'number' }],
    ['a key that does not hold', { style: 'key', projectKey: 'abc' }],
    ['a key with no style', { projectKey: 'ABC' }],
    ['a text', 'ABC'],
    ['false', false]
  ])('keeps the URL when ticketKey says %s: the developer chose something else', (_name, ticketKey) => {
    expect(legacyJiraUrl(manifest(`${SITE}/browse/ABC`, { ticketKey }))).toEqual({ action: 'keep', reason: 'contradiction' })
  })

  it.each(WITHOUT_KEY)('keeps a URL with no key to read, whatever ticketKey says: %s', (_name, url) => {
    expect(legacyJiraUrl(manifest(url))).toEqual({ action: 'keep', reason: 'no-key' })
    expect(legacyJiraUrl(manifest(url, { ticketKey: { style: 'key', projectKey: 'ABC' } }))).toEqual({ action: 'keep', reason: 'no-key' })
  })

  it.each(['', '  \n'])('removes a URL that holds nothing: %j', (url) => {
    expect(legacyJiraUrl(manifest(url))).toEqual({ action: 'remove' })
    expect(legacyJiraUrl(manifest(url, { ticketKey: { style: 'number' } }))).toEqual({ action: 'remove' })
  })

  it.each([
    ['another tool', manifest(`${SITE}/browse/ABC`, { tool: 'github-projects' })],
    ['no tool', manifest(`${SITE}/browse/ABC`, { tool: undefined })],
    ['no URL', manifest(undefined)],
    ['a URL that is not a text', manifest(['https://x'])],
    ['no workflow', {}],
    ['a workflow that is a list', { workflow: [] }],
    ['no manifest', undefined]
  ])('has nothing to do with %s', (_name, value) => {
    expect(legacyJiraUrl(value)).toEqual({ action: 'none' })
  })

  it('changes nothing in the manifest, and never gives back a part of the URL but the key', () => {
    for (const [, url] of [...WITH_KEY, ...WITHOUT_KEY]) {
      const given = manifest(url)
      const before = JSON.stringify(given)
      expect(JSON.stringify(legacyJiraUrl(given))).not.toMatch(/https?:|your-domain|atlassian|github|example/i)
      expect(JSON.stringify(given)).toBe(before)
    }
  })
})
