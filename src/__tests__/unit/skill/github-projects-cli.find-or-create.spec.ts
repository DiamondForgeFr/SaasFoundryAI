import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { GITHUB_ADAPTER, githubContract } from '../../helpers/board-contract'

// #1523 — the capability `find-or-create` of the GitHub adapter: `find-tickets` and `close-duplicate`, what `sf security ticket` asks of the ticket tool. The `gh` on the
// PATH is a stand-in that answers from files: no real issue is ever read, closed or commented.

interface Run {
  code: number
  stdout: string
  stderr: string
}

interface Sandbox {
  dir: string
  /** Every `gh` call, one line each. */
  calls: () => string[]
  fixture: (name: string, content: unknown) => void
  run: (args: string[], extraEnv?: NodeJS.ProcessEnv) => Promise<Run>
  cleanup: () => void
}

const issue = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  state: 'open',
  state_reason: null,
  title: `Issue ${number}`,
  body: '',
  author_association: 'OWNER',
  created_at: '2026-12-23T05:17:00Z',
  updated_at: '2026-12-23T06:00:00Z',
  ...extra
})

const MARKER = '<!-- sf-security-advisory: GHSA-aaaa-bbbb-cccc -->'

function sandbox(): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-find-or-create-'))
  const bin = path.join(dir, 'bin')
  const fixtures = path.join(dir, 'fixtures')
  const log = path.join(dir, 'gh-calls.log')
  mkdirSync(bin)
  mkdirSync(fixtures)
  writeFileSync(log, '')
  writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { projectUrl: 'https://github.com/orgs/Fake/projects/42' } }))
  const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
if [ "$1" = repo ]; then printf 'FakeOrg/FakeRepo'; exit 0; fi
if [ "$1" = api ]; then
  case "$2" in
    repos/FakeOrg/FakeRepo/issues\\?*)
      page=\${2##*page=}
      [ -n "$LIST_FAILS" ] && { echo "HTTP 502" >&2; exit 1; }
      if [ -f "${fixtures}/page-$page.json" ]; then cat "${fixtures}/page-$page.json"; else echo '[]'; fi
      exit 0 ;;
    repos/FakeOrg/FakeRepo/issues/*)
      number=\${2##*/}
      if [ -f "${fixtures}/issue-$number.json" ]; then cat "${fixtures}/issue-$number.json"; exit 0; fi
      if [ -n "$READ_FAILS" ]; then echo "HTTP 500" >&2; exit 1; fi
      echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  esac
fi
if [ "$1" = issue ] && [ "$2" = close ]; then
  [ -n "$CLOSE_FAILS" ] && { echo "HTTP 403" >&2; exit 1; }
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`
  writeFileSync(path.join(bin, 'gh'), gh)
  chmodSync(path.join(bin, 'gh'), 0o755)
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, HOME: dir, NO_COLOR: '1', SF_SKILL_NO_WARN: '1' }
  return {
    dir,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    fixture: (name, content) => writeFileSync(path.join(fixtures, name), JSON.stringify(content)),
    run: (args, extraEnv = {}) =>
      new Promise((resolve) => {
        execFile('/bin/bash', [GITHUB_ADAPTER, ...args], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' }, (error, stdout, stderr) => {
          resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr })
        })
      }),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

describe('github-projects-cli.sh find-tickets and close-duplicate, the capability find-or-create (#1523)', () => {
  let box: Sandbox
  beforeEach(() => {
    box = sandbox()
  })
  afterEach(() => box.cleanup())

  it('is a capability the adapter declares, with both commands, and lists them in its usage', async () => {
    expect(githubContract().optional['find-or-create']).toEqual(['find-tickets', 'close-duplicate'])
    const help = await box.run(['help'])
    expect(help.stdout).toContain('find-tickets (--contains <text>')
    expect(help.stdout).toContain('close-duplicate <ticket> --of <ticket>')
  })

  describe('find-tickets --contains', () => {
    it('answers the tickets whose body holds the text, as the contract reads them: lower-case state, the association of the author, no pull request', async () => {
      box.fixture('page-1.json', [
        issue(14, { body: `A ticket\n\n${MARKER}\n`, author_association: 'NONE', state: 'closed', state_reason: 'NOT_PLANNED' }),
        issue(13, { body: 'No marker here' }),
        issue(12, { body: `${MARKER}`, pull_request: { url: 'https://example.invalid/pull/12' } }),
        issue(11, { body: null }),
        issue(10, { body: `${MARKER}\n`, author_association: null })
      ])
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.complete).toBe(true)
      expect(answer.tickets).toEqual([
        {
          number: 14,
          state: 'closed',
          stateReason: 'not_planned',
          title: 'Issue 14',
          body: `A ticket\n\n${MARKER}\n`,
          authorAssociation: 'NONE',
          createdAt: '2026-12-23T05:17:00Z',
          updatedAt: '2026-12-23T06:00:00Z'
        },
        { number: 10, state: 'open', stateReason: null, title: 'Issue 10', body: `${MARKER}\n`, authorAssociation: null, createdAt: '2026-12-23T05:17:00Z', updatedAt: '2026-12-23T06:00:00Z' }
      ])
    })

    it('reads the list of issues itself, newest first, all states: never the search index', async () => {
      box.fixture('page-1.json', [])
      await box.run(['find-tickets', '--contains', 'x'])
      expect(box.calls()).toEqual(['repo view --json nameWithOwner --jq .nameWithOwner', 'api repos/FakeOrg/FakeRepo/issues?state=all&sort=created&direction=desc&per_page=100&page=1'])
      expect(box.calls().join('\n')).not.toContain('search')
    })

    it('goes on to the next page while a page is full, and stops at the first that is not, and says the list is complete', async () => {
      box.fixture(
        'page-1.json',
        Array.from({ length: 100 }, (_, index) => issue(500 - index, { body: index === 99 ? MARKER : 'x' }))
      )
      box.fixture('page-2.json', [issue(3, { body: MARKER }), issue(2, { body: 'x' })])
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])
      const answer = JSON.parse(result.stdout)
      expect(answer.complete).toBe(true)
      expect(answer.tickets.map((ticket: { number: number }) => ticket.number)).toEqual([401, 3])
      expect(box.calls().filter((call) => call.startsWith('api'))).toHaveLength(2)
    })

    it('stops after forty pages and says the list was not read to its end', async () => {
      for (let page = 1; page <= 45; page++)
        box.fixture(
          `page-${page}.json`,
          Array.from({ length: 100 }, (_, index) => issue(10_000 - page * 100 - index, { body: page === 40 && index === 0 ? MARKER : 'x' }))
        )
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.complete).toBe(false)
      expect(answer.tickets).toHaveLength(1)
      expect(box.calls().filter((call) => call.startsWith('api'))).toHaveLength(40)
    })

    it('limits the list to what was updated since a time, which is checked', async () => {
      box.fixture('page-1.json', [])
      const ok = await box.run(['find-tickets', '--contains', 'x', '--since', '2026-12-23T05:00:00Z'])
      expect(ok.code).toBe(0)
      expect(box.calls().join('\n')).toContain('per_page=100&since=2026-12-23T05:00:00Z&page=1')
      for (const since of ['yesterday', '2026-12-23', '2026-12-23T05:00:00Z&state=closed', '2026-12-23T05:00:00+02:00', '$(date)']) {
        const refused = await box.run(['find-tickets', '--contains', 'x', '--since', since])
        expect(refused.code).toBe(1)
        expect(refused.stdout).toBe('')
      }
    })

    it('hands the text to jq as data: quotes, dollars and backticks are text, and nothing runs', async () => {
      const needle = `a"b$(touch pwned)\`id\`'c`
      box.fixture('page-1.json', [issue(5, { body: `before ${needle} after` }), issue(4, { body: 'plain' })])
      const result = await box.run(['find-tickets', '--contains', needle])
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout).tickets.map((ticket: { number: number }) => ticket.number)).toEqual([5])
      expect(existsSync(path.join(box.dir, 'pwned'))).toBe(false)
    })

    it('refuses a missing text, a long one, and a mix of the two modes', async () => {
      for (const args of [
        ['find-tickets'],
        ['find-tickets', '--contains'],
        ['find-tickets', '--contains', ''],
        ['find-tickets', '--contains', 'x'.repeat(201)],
        ['find-tickets', '--contains', 'x', '--ticket', '4'],
        ['find-tickets', '--bogus']
      ]) {
        const result = await box.run(args)
        expect(result.code).toBe(1)
        expect(result.stdout).toBe('')
      }
      expect(box.calls().filter((call) => call.startsWith('api'))).toEqual([])
    })

    it('fails, with no answer on its standard output, when the list cannot be read', async () => {
      box.fixture('page-1.json', [issue(1, { body: MARKER })])
      const result = await box.run(['find-tickets', '--contains', 'x'], { LIST_FAILS: '1' })
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('could not list the issues')
    })
  })

  describe('find-tickets --ticket', () => {
    it('reads one ticket fresh', async () => {
      box.fixture('issue-7.json', issue(7, { body: `${MARKER}\n`, state: 'closed', state_reason: 'duplicate' }))
      const result = await box.run(['find-tickets', '--ticket', '7'])
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        complete: true,
        tickets: [
          {
            number: 7,
            state: 'closed',
            stateReason: 'duplicate',
            title: 'Issue 7',
            body: `${MARKER}\n`,
            authorAssociation: 'OWNER',
            createdAt: '2026-12-23T05:17:00Z',
            updatedAt: '2026-12-23T06:00:00Z'
          }
        ]
      })
      expect(box.calls()).toContain('api repos/FakeOrg/FakeRepo/issues/7')
    })

    it('answers no ticket for a pull request, and for a number that is none, and fails for anything else', async () => {
      box.fixture('issue-8.json', issue(8, { pull_request: { url: 'https://example.invalid/pull/8' } }))
      expect(JSON.parse((await box.run(['find-tickets', '--ticket', '8'])).stdout)).toEqual({ complete: true, tickets: [] })
      expect(JSON.parse((await box.run(['find-tickets', '--ticket', '99'])).stdout)).toEqual({ complete: true, tickets: [] })
      const broken = await box.run(['find-tickets', '--ticket', '99'], { READ_FAILS: '1' })
      expect(broken.code).toBe(1)
      expect(broken.stdout).toBe('')
    })

    it.each(['', 'abc', '0', '-1', '1.5', '12 13', '1234567890', '7/../8'])('refuses --ticket %j', async (ticket) => {
      const result = await box.run(['find-tickets', '--ticket', ticket])
      expect(result.code).toBe(1)
      expect(box.calls().filter((call) => call.startsWith('api'))).toEqual([])
    })

    it('takes no time to limit it', async () => {
      const result = await box.run(['find-tickets', '--ticket', '7', '--since', '2026-12-23T05:00:00Z'])
      expect(result.code).toBe(1)
    })
  })

  describe('close-duplicate', () => {
    it('closes the ticket as a duplicate of the earlier one, with the comment', async () => {
      const result = await box.run(['close-duplicate', '13', '--of', '12', '--comment', 'Closed as a duplicate of #12.'])
      expect(result.code).toBe(0)
      expect(box.calls()).toEqual(['issue close 13 --duplicate-of 12 --comment Closed as a duplicate of #12.'])
    })

    it('closes it with no comment when none is given', async () => {
      expect((await box.run(['close-duplicate', '13', '--of', '12'])).code).toBe(0)
      expect(box.calls()).toEqual(['issue close 13 --duplicate-of 12'])
    })

    it('passes a comment as one argument, whatever it holds', async () => {
      const comment = 'a "quoted" $(touch pwned) `id` ; rm -rf x'
      expect((await box.run(['close-duplicate', '13', '--of', '12', '--comment', comment])).code).toBe(0)
      expect(box.calls()).toEqual([`issue close 13 --duplicate-of 12 --comment ${comment}`])
      expect(existsSync(path.join(box.dir, 'pwned'))).toBe(false)
    })

    it.each([
      ['no ticket', ['close-duplicate']],
      ['no --of', ['close-duplicate', '13']],
      ['--of with no number', ['close-duplicate', '13', '--of']],
      ['a ticket that is its own duplicate', ['close-duplicate', '13', '--of', '13']],
      ['a ticket that is no number', ['close-duplicate', 'abc', '--of', '12']],
      ['an --of that is no number', ['close-duplicate', '13', '--of', 'abc']],
      ['an empty comment', ['close-duplicate', '13', '--of', '12', '--comment', '']],
      ['a comment of more than 2000 characters', ['close-duplicate', '13', '--of', '12', '--comment', 'x'.repeat(2001)]],
      ['another reason', ['close-duplicate', '13', '--of', '12', '--reason', 'completed']]
    ])('refuses %s and closes nothing', async (_label, args) => {
      const result = await box.run(args)
      expect(result.code).toBe(1)
      expect(box.calls().filter((call) => call.startsWith('issue'))).toEqual([])
    })

    it('fails when the forge refuses it', async () => {
      const result = await box.run(['close-duplicate', '13', '--of', '12'], { CLOSE_FAILS: '1' })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('could not close #13 as a duplicate of #12')
    })
  })
})
