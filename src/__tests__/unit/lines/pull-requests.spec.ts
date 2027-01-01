import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import {
  codeHostPullRequestSource,
  ghPullRequestSource,
  groupByBase,
  LIST_LIMIT,
  offlinePullRequestSource,
  parsePullRequests,
  pullRequestsAreOnGithub,
  unsupportedPullRequestSource,
  type LinePullRequest
} from '../../../lines/pull-requests'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1442 (FR-LINES-011) — the open pull requests of the lines: one call to the forge for the whole repository, only with the network, and
// a forge that does not answer leaves them unread with the reason, never an error.

const SHA = 'a'.repeat(40)
const pr = (number: number, base: string, draft = false): LinePullRequest => ({
  number,
  title: `title ${number}`,
  base,
  head: `feature/${number}-x`,
  headSha: SHA,
  crossRepository: false,
  draft,
  url: `https://example.test/pull/${number}`
})
const answer = (...entries: Array<Record<string, unknown>>): string => JSON.stringify(entries)
const valid = {
  number: 12,
  title: 'Add the thing',
  baseRefName: 'develop',
  headRefName: 'feature/12-add-the-thing',
  headRefOid: SHA,
  isCrossRepository: false,
  isDraft: false,
  url: 'https://example.test/pull/12'
}

describe('parsePullRequests', () => {
  it('reads the contract of gh pr list --json, with the head of each pull request (#1438)', () => {
    expect(parsePullRequests(answer(valid, { ...valid, number: 13, isDraft: true, baseRefName: 'rc-1.6.0', isCrossRepository: true }))).toEqual({
      ok: true,
      pullRequests: [
        { number: 12, title: 'Add the thing', base: 'develop', head: 'feature/12-add-the-thing', headSha: SHA, crossRepository: false, draft: false, url: 'https://example.test/pull/12' },
        { number: 13, title: 'Add the thing', base: 'rc-1.6.0', head: 'feature/12-add-the-thing', headSha: SHA, crossRepository: true, draft: true, url: 'https://example.test/pull/12' }
      ]
    })
  })

  it('reads no pull request as an empty list, which is an answer', () => {
    expect(parsePullRequests('[]')).toEqual({ ok: true, pullRequests: [] })
  })

  it.each([
    ['text that is not JSON', 'not json', 'is not JSON'],
    ['an object', '{}', 'is not a JSON array'],
    ['an entry that is not an object', '[1]', 'pull request 1 is not an object'],
    ['a pull request without a number', answer({ ...valid, number: undefined }), 'pull request 1 has no number'],
    ['a number that is no whole number', answer({ ...valid, number: 1.5 }), 'pull request 1 has no number'],
    ['a pull request without a title', answer({ ...valid, title: undefined }), 'has no title'],
    ['a pull request without a base', answer({ ...valid, baseRefName: '' }), 'has no base branch'],
    ['a pull request without a head branch', answer({ ...valid, headRefName: '' }), 'has no head branch'],
    ['a pull request whose head branch is not text', answer({ ...valid, headRefName: 7 }), 'has no head branch'],
    ['a pull request without a head commit', answer({ ...valid, headRefOid: undefined }), 'has no head commit'],
    ['a head commit that is no object name', answer({ ...valid, headRefOid: 'not-a-sha' }), 'has no head commit'],
    ['a pull request that does not say whether its head is in a fork', answer({ ...valid, isCrossRepository: 'no' }), 'does not say whether its head is in a fork'],
    ['a pull request that does not say whether it is a draft', answer({ ...valid, isDraft: 'no' }), 'does not say whether it is a draft']
  ])('refuses %s, and says what is wrong', (_name, output, detail) => {
    const parsed = parsePullRequests(output)
    expect(parsed.ok).toBe(false)
    expect(!parsed.ok && parsed.detail).toContain(detail)
  })

  it('keeps a pull request whose url is missing, with an empty one', () => {
    expect(parsePullRequests(answer({ ...valid, url: undefined }))).toMatchObject({ ok: true, pullRequests: [{ url: '' }] })
  })
})

describe('groupByBase', () => {
  it('groups the pull requests by the branch they go into, oldest first, and gives every branch an entry', () => {
    const grouped = groupByBase([pr(30, 'develop'), pr(12, 'rc-1.6.0', true), pr(21, 'develop'), pr(40, 'feature/x')], ['rc-1.6.0', 'develop', 'milestone/1.7.0'])

    expect([...grouped.entries()].map(([branch, list]) => [branch, list.map((entry) => entry.number)])).toEqual([
      ['rc-1.6.0', [12]],
      ['develop', [21, 30]],
      ['milestone/1.7.0', []]
    ])
  })
})

describe('the sources that ask nothing', () => {
  it('answers offline without a call', async () => {
    expect(await offlinePullRequestSource.listOpen()).toEqual({ ok: false, reason: 'offline', detail: '--no-network was given' })
  })

  it('says the project has no pull request list when its ticket tool is not GitHub', async () => {
    expect(await unsupportedPullRequestSource('no list').listOpen()).toEqual({ ok: false, reason: 'unsupported', detail: 'no list' })
  })
})

describe('ghPullRequestSource', () => {
  let dir: string
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-prs-'))
    env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** A `gh` that runs `body`, in a directory that comes first on the PATH; it writes its arguments to calls.log. */
  const withGh = (body: string): void => {
    const file = path.join(dir, 'gh')
    writeFileSync(file, `#!/bin/sh\necho "$*" >> '${path.join(dir, 'calls.log')}'\n${body}\n`)
    chmodSync(file, 0o755)
  }
  const calls = (): string[] => readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n')

  it('asks once for every open pull request, in one call, with no prompt', async () => {
    withGh(`printf '%s' '${answer(valid)}'`)

    const read = await ghPullRequestSource(dir, { env }).listOpen()

    expect(read).toEqual({
      ok: true,
      pullRequests: [{ number: 12, title: 'Add the thing', base: 'develop', head: 'feature/12-add-the-thing', headSha: SHA, crossRepository: false, draft: false, url: 'https://example.test/pull/12' }]
    })
    // one more than the limit is asked for, so that a list that was cut shows
    expect(calls()).toEqual([`pr list --state open --limit ${LIST_LIMIT + 1} --json number,title,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft,url`])
  })

  // #1438 — a list that holds more than the limit was cut, and the oldest pull requests are missing: a sync that moved the tickets it knows
  // would leave the others on the old commits of a rewritten line, so it is a failed read and not a short list
  it('reads a list that was cut at the limit as a failure', async () => {
    const many = Array.from({ length: LIST_LIMIT + 1 }, (_, index) => ({ ...valid, number: index + 1 }))
    withGh(`printf '%s' '${answer(...many)}'`)

    expect(await ghPullRequestSource(dir, { env }).listOpen()).toEqual({
      ok: false,
      reason: 'failed',
      detail: `the repository has more than ${LIST_LIMIT} open pull requests, and the list is cut`
    })
  })

  it('reads a list of exactly the limit as complete', async () => {
    const full = Array.from({ length: LIST_LIMIT }, (_, index) => ({ ...valid, number: index + 1 }))
    withGh(`printf '%s' '${answer(...full)}'`)

    const read = await ghPullRequestSource(dir, { env }).listOpen()

    expect(read.ok).toBe(true)
  })

  it('reads a failure as unread with what gh said, never as an error', async () => {
    withGh(`echo 'HTTP 401: Bad credentials' >&2
echo 'a second line' >&2
exit 1`)

    expect(await ghPullRequestSource(dir, { env }).listOpen()).toEqual({ ok: false, reason: 'failed', detail: 'HTTP 401: Bad credentials' })
  })

  it('reads an answer that is not the contract as a failure', async () => {
    withGh(`printf '%s' '{"nope": true}'`)

    expect(await ghPullRequestSource(dir, { env }).listOpen()).toEqual({ ok: false, reason: 'failed', detail: 'the pull request list is not a JSON array' })
  })

  it('bounds the call, and says how long it was given', async () => {
    withGh('exec sleep 30')

    const started = Date.now()
    const read = await ghPullRequestSource(dir, { env, timeoutMs: 300 }).listOpen()

    expect(Date.now() - started).toBeLessThan(10_000)
    expect(read).toEqual({ ok: false, reason: 'failed', detail: 'the call did not answer within 0.3 s' })
  })

  it('reads a machine without gh as unsupported', async () => {
    const read = await ghPullRequestSource(dir, { env: { ...env, PATH: dir } }).listOpen()

    expect(read).toEqual({ ok: false, reason: 'unsupported', detail: 'the GitHub CLI (gh) is not installed' })
  })
})

// #1513 — the pull requests are on the code host, not on the ticket tool: a project whose tickets are in Jira or Notion, or that has none,
// has them read on GitHub when its code is there.
describe('where the pull requests of a project are', () => {
  let fixture: LinesRepo

  beforeEach(() => {
    fixture = linesRepo()
  })
  afterEach(() => fixture.cleanup())

  const originAt = (url: string): void => {
    fixture.repo.git(['remote', 'set-url', 'origin', url])
  }

  it('are on GitHub for a project whose tickets are GitHub issues, whatever its origin says', () => {
    expect(pullRequestsAreOnGithub(fixture.dir, 'github-projects', fixture.env)).toBe(true)
  })

  it.each(['jira', 'notion', 'none', undefined])('are on GitHub for a project whose tickets are %s when its origin is a GitHub repository', (tool) => {
    for (const url of ['https://github.com/example/lines.git', 'git@github.com:example/lines.git', 'ssh://git@github.com:22/example/lines', 'https://GitHub.com/example/lines']) {
      originAt(url)

      expect(pullRequestsAreOnGithub(fixture.dir, tool, fixture.env)).toBe(true)
    }
  })

  it.each(['jira', 'none', undefined])('are not for a project whose tickets are %s when its origin is not on GitHub', (tool) => {
    for (const url of ['https://gitlab.example.test/example/lines.git', 'git@bitbucket.example.test:example/lines.git', fixture.repo.originDir]) {
      originAt(url)

      expect(pullRequestsAreOnGithub(fixture.dir, tool, fixture.env)).toBe(false)
    }
    fixture.repo.git(['remote', 'remove', 'origin'])
    expect(pullRequestsAreOnGithub(fixture.dir, tool, fixture.env)).toBe(false)
  })

  it('count a GitHub Enterprise Server host when GH_HOST names it, and no other', () => {
    originAt('git@ghe.example.test:example/lines.git')

    expect(pullRequestsAreOnGithub(fixture.dir, 'jira', fixture.env)).toBe(false)
    expect(pullRequestsAreOnGithub(fixture.dir, 'jira', { ...fixture.env, GH_HOST: 'GHE.example.test' })).toBe(true)
    expect(pullRequestsAreOnGithub(fixture.dir, 'jira', { ...fixture.env, GH_HOST: 'other.example.test' })).toBe(false)
  })

  describe('codeHostPullRequestSource', () => {
    let dir: string
    let env: NodeJS.ProcessEnv

    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-code-host-'))
      writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho "$*" >> '${path.join(dir, 'calls.log')}'\nprintf '%s' '${answer(valid)}'\n`)
      chmodSync(path.join(dir, 'gh'), 0o755)
      env = { ...fixture.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` }
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    it('asks gh for the pull requests of a project whose tickets are in Jira and whose code is on GitHub', async () => {
      originAt('https://github.com/example/lines.git')

      const read = await codeHostPullRequestSource(fixture.dir, 'jira', { env }).listOpen()

      expect(read.ok).toBe(true)
      expect(readFileSync(path.join(dir, 'calls.log'), 'utf8')).toContain('pr list --state open')
    })

    it('asks nothing of a project whose code is not on GitHub, and says so', async () => {
      originAt('https://gitlab.example.test/example/lines.git')

      const read = await codeHostPullRequestSource(fixture.dir, 'jira', { env }).listOpen()

      expect(read).toEqual({
        ok: false,
        reason: 'unsupported',
        detail: 'the code of the project is not on GitHub (its origin is not a repository of github.com), and only GitHub has a pull request list this reads'
      })
      expect(() => readFileSync(path.join(dir, 'calls.log'), 'utf8')).toThrow()
    })
  })
})
