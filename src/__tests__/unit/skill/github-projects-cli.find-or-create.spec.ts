import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { GITHUB_ADAPTER, githubContract } from '../../helpers/board-contract'
import { hermeticPath } from '../../helpers/hermetic-path'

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
  user: { login: 'maintainer' },
  author_association: 'OWNER',
  created_at: '2026-12-23T05:17:00Z',
  updated_at: '2026-12-23T06:00:00Z',
  ...extra
})

/** An issue as GraphQL answers it: the open issues are read by cursor. */
const node = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  state: 'OPEN',
  stateReason: null,
  title: `Issue ${number}`,
  body: '',
  author: { login: 'maintainer', __typename: 'User' },
  authorAssociation: 'OWNER',
  createdAt: '2026-12-23T05:17:00Z',
  updatedAt: '2026-12-23T06:00:00Z',
  ...extra
})

/** A page of the open issues, and the cursor of the page that follows it (`null` for the last). */
const openPage = (nodes: unknown[], next: string | null) => ({ data: { repository: { issues: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } })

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
  // As strict as the real gh where the adapter leans on it: the list is filtered by the state and the time it is asked for, the account and the permission of an
  // author are separate calls that can fail, and a gh that is too old for `--duplicate-of` (OLD_GH) refuses the flag the way gh does.
  const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
if [ "$1" = repo ]; then printf 'FakeOrg/FakeRepo'; exit 0; fi
if [ "$1" = api ]; then
  case "$2" in
    user)
      [ -n "$USER_FAILS" ] && { echo "HTTP 403" >&2; exit 1; }
      if [ -f "${fixtures}/user.json" ]; then cat "${fixtures}/user.json"; else echo '{"login":"dev-account"}'; fi
      exit 0 ;;
    repos/FakeOrg/FakeRepo/collaborators/*/permission)
      login=\${2#repos/FakeOrg/FakeRepo/collaborators/}
      login=\${login%/permission}
      [ -n "$PERM_FAILS" ] && { echo "HTTP 403" >&2; exit 1; }
      if [ -f "${fixtures}/permission-$login.json" ]; then cat "${fixtures}/permission-$login.json"; exit 0; fi
      echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
    repos/FakeOrg/FakeRepo/issues\\?*)
      page=\${2##*page=}
      [ -n "$LIST_FAILS" ] && { echo "HTTP 502" >&2; exit 1; }
      state=all
      [[ "$2" =~ state=([a-z]+) ]] && state=\${BASH_REMATCH[1]}
      since=""
      [[ "$2" =~ since=([^&]+) ]] && since=\${BASH_REMATCH[1]}
      if [ -f "${fixtures}/page-$page.json" ]; then
        jq -c --arg state "$state" --arg since "$since" '[ .[] | select($state == "all" or .state == $state) | select($since == "" or .updated_at >= $since) ]' "${fixtures}/page-$page.json"
      else echo '[]'; fi
      exit 0 ;;
    graphql)
      [ -n "$GRAPHQL_FAILS" ] && { echo "HTTP 502" >&2; exit 1; }
      case "$*" in
        *"states: OPEN"*)
          # a page of the open issues, by cursor: the page that follows the cursor given (the first one has none), updated since the time given
          after=first
          re='after=([^ ]+)'
          [[ "$*" =~ $re ]] && after=\${BASH_REMATCH[1]}
          since=""
          re='since=([^ ]+)'
          [[ "$*" =~ $re ]] && since=\${BASH_REMATCH[1]}
          if [ -f "${fixtures}/open-$after.json" ]; then
            jq -c --arg since "$since" '.data.repository.issues.nodes |= map(select($since == "" or .updatedAt >= $since))' "${fixtures}/open-$after.json"
          else echo '{"data":{"repository":{"issues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}'; fi
          exit 0 ;;
      esac
      # the history of the saves of a body, as GraphQL answers it (one ticket per spec)
      if [ -f "${fixtures}/edits.json" ]; then cat "${fixtures}/edits.json"; exit 0; fi
      echo '{"data":{"repository":{"issue":null}}}'; exit 0 ;;
    repos/FakeOrg/FakeRepo/issues/*)
      number=\${2##*/}
      if [ -f "${fixtures}/issue-$number.json" ]; then cat "${fixtures}/issue-$number.json"; exit 0; fi
      if [ -n "$READ_FAILS" ]; then echo "HTTP 500" >&2; exit 1; fi
      echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  esac
fi
if [ "$1" = issue ] && [ "$2" = close ]; then
  case "$*" in *--duplicate-of*) [ -n "$OLD_GH" ] && { echo "unknown flag: --duplicate-of" >&2; exit 1; } ;; esac
  [ -n "$CLOSE_FAILS" ] && { echo "HTTP 403" >&2; exit 1; }
  exit 0
fi
if [ "$1" = issue ] && [ "$2" = comment ]; then
  [ -n "$COMMENT_FAILS" ] && { echo "HTTP 403" >&2; exit 1; }
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`
  writeFileSync(path.join(bin, 'gh'), gh)
  chmodSync(path.join(bin, 'gh'), 0o755)
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:${hermeticPath('/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin')}`, HOME: dir, NO_COLOR: '1', SF_SKILL_NO_WARN: '1' }
  return {
    dir,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    fixture: (name, content) => writeFileSync(path.join(fixtures, name), JSON.stringify(content)),
    run: (args, extraEnv = {}) =>
      new Promise((resolve) => {
        execFile('/bin/bash', [GITHUB_ADAPTER, ...args], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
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
    it('answers the tickets whose body holds the text, as the contract reads them: lower-case state, the author and its association, no pull request, and the tickets of an author the repository does not believe only counted', async () => {
      box.fixture('page-1.json', [
        issue(14, { body: `A ticket\n\n${MARKER}\n`, author_association: 'MEMBER', state: 'closed', state_reason: 'NOT_PLANNED' }),
        issue(13, { body: 'No marker here' }),
        issue(12, { body: `${MARKER}`, pull_request: { url: 'https://example.invalid/pull/12' } }),
        issue(11, { body: null }),
        issue(10, { body: `${MARKER}\n`, author_association: null }),
        issue(9, { body: `${MARKER}\n`, author_association: 'NONE', user: { login: 'someone' } }),
        issue(8, { body: `${MARKER}\n`, author_association: 'CONTRIBUTOR', user: null })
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
          authorAssociation: 'MEMBER',
          author: 'maintainer',
          authorPermission: null,
          createdAt: '2026-12-23T05:17:00Z',
          updatedAt: '2026-12-23T06:00:00Z'
        }
      ])
      // an author whose association the forge does not say, a stranger and a deleted account: counted, listed by number and author, and never carried
      expect(answer.ignoredTotal).toBe(3)
      expect(answer.ignored).toEqual([
        { number: 10, author: 'maintainer' },
        { number: 9, author: 'someone' },
        { number: 8, author: null }
      ])
      // the one body in the answer is the one of the believed ticket
      expect(result.stdout.split('GHSA-aaaa-bbbb-cccc')).toHaveLength(2)
      expect(answer.viewer).toBe('dev-account')
    })

    it('reads the list of issues itself, newest first, all states: never the search index', async () => {
      box.fixture('page-1.json', [])
      await box.run(['find-tickets', '--contains', 'x'])
      expect(box.calls()).toEqual(['repo view --json nameWithOwner --jq .nameWithOwner', 'api user', 'api repos/FakeOrg/FakeRepo/issues?state=all&sort=created&direction=desc&per_page=100&page=1'])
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
      expect(box.calls().filter((call) => call.startsWith('api repos/FakeOrg/FakeRepo/issues?'))).toHaveLength(2)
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
      expect(box.calls().filter((call) => call.startsWith('api repos/FakeOrg/FakeRepo/issues?'))).toHaveLength(40)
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

  describe('find-tickets --type (#1531)', () => {
    const typed = (number: number, name: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> => issue(number, { type: name === null ? null : { name }, ...extra })
    const numbers = (stdout: string): number[] => (JSON.parse(stdout) as { tickets: { number: number }[] }).tickets.map((ticket) => ticket.number)

    it('lists the tickets of the type to the last page, whoever opened them, and asks GitHub for that type alone', async () => {
      box.fixture(
        'page-1.json',
        Array.from({ length: 100 }, (_, n) => typed(n + 1, 'sf-spike', { state: n % 2 ? 'open' : 'closed' }))
      )
      box.fixture('page-2.json', [
        typed(101, 'SF-Spike', { author_association: 'NONE', user: { login: 'stranger' } }),
        typed(102, 'sf-task'),
        typed(103, null),
        typed(104, 'sf-spike', { pull_request: {} })
      ])
      const result = await box.run(['find-tickets', '--type', 'sf-spike', '--state', 'all'])
      expect(result.code).toBe(0)
      expect(numbers(result.stdout)).toEqual(Array.from({ length: 101 }, (_, n) => n + 1))
      expect(JSON.parse(result.stdout)).toMatchObject({ complete: true, ignoredTotal: 0 })
      const lists = box.calls().filter((call) => call.includes('/issues?'))
      expect(lists).toHaveLength(2)
      expect(lists.every((call) => call.includes('&type=sf-spike&'))).toBe(true)
    })

    it('says when it did not reach the end, and reads the open ones too', async () => {
      const page = Array.from({ length: 100 }, (_, n) => typed(n + 1, 'sf-spike'))
      for (let n = 1; n <= 6; n += 1) box.fixture(`page-${n}.json`, page)
      expect(JSON.parse((await box.run(['find-tickets', '--type', 'sf-spike'])).stdout)).toMatchObject({ complete: false })
      box.fixture('page-1.json', [typed(1, 'sf-spike'), typed(2, 'sf-spike', { state: 'closed' })])
      expect(numbers((await box.run(['find-tickets', '--type', 'sf-spike', '--state', 'open'])).stdout)).toEqual([1])
    })

    it('fails when the list fails: GitHub refuses a type the organisation does not have', async () => {
      expect(await box.run(['find-tickets', '--type', 'sf-spike'], { LIST_FAILS: '1' })).toMatchObject({ code: 1, stdout: '' })
    })

    it.each([[['--type']], [['--type', '']], [['--type', 'a&state=open']], [['--type', 'x', '--contains', 'y']], [['--type', 'x', '--ticket', '4']]])('refuses %j', async (args) => {
      const result = await box.run(['find-tickets', ...args])
      expect([result.code, result.stdout, box.calls()]).toEqual([1, '', []])
    })
  })

  describe('find-tickets --ticket', () => {
    it('reads one ticket fresh', async () => {
      box.fixture('issue-7.json', issue(7, { body: `${MARKER}\n`, state: 'closed', state_reason: 'duplicate' }))
      const result = await box.run(['find-tickets', '--ticket', '7'])
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        complete: true,
        viewer: null,
        ignoredTotal: 0,
        ignored: [],
        tickets: [
          {
            number: 7,
            state: 'closed',
            stateReason: 'duplicate',
            title: 'Issue 7',
            body: `${MARKER}\n`,
            authorAssociation: 'OWNER',
            author: 'maintainer',
            authorPermission: null,
            createdAt: '2026-12-23T05:17:00Z',
            updatedAt: '2026-12-23T06:00:00Z'
          }
        ]
      })
      expect(box.calls()).toContain('api repos/FakeOrg/FakeRepo/issues/7')
    })

    it('does not judge the author of the one ticket it is asked for: it answers it, with who wrote it', async () => {
      box.fixture('issue-7.json', issue(7, { body: MARKER, author_association: 'NONE', user: { login: 'someone' } }))
      const answer = JSON.parse((await box.run(['find-tickets', '--ticket', '7'])).stdout)
      expect(answer.tickets[0]).toMatchObject({ number: 7, authorAssociation: 'NONE', author: 'someone' })
    })

    it('answers no ticket for a pull request, and for a number that is none, and fails for anything else', async () => {
      const none = { complete: true, viewer: null, ignoredTotal: 0, ignored: [], tickets: [] }
      box.fixture('issue-8.json', issue(8, { pull_request: { url: 'https://example.invalid/pull/8' } }))
      expect(JSON.parse((await box.run(['find-tickets', '--ticket', '8'])).stdout)).toEqual(none)
      expect(JSON.parse((await box.run(['find-tickets', '--ticket', '99'])).stdout)).toEqual(none)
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

    describe('with a gh that has no --duplicate-of (M1)', () => {
      it('closes as not planned in one call whose comment names the earlier ticket, and says that it did', async () => {
        const result = await box.run(['close-duplicate', '13', '--of', '12', '--comment', 'Closed as a duplicate of #12.'], { OLD_GH: '1' })
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('closed as not planned')
        expect(result.stdout).toContain('#12')
        expect(box.calls()).toEqual(['issue close 13 --duplicate-of 12 --comment Closed as a duplicate of #12.', 'issue close 13 --reason not planned --comment Closed as a duplicate of #12.'])
      })

      it('says which ticket it is a duplicate of, in the comment, when it was given none', async () => {
        expect((await box.run(['close-duplicate', '13', '--of', '12'], { OLD_GH: '1' })).code).toBe(0)
        expect(box.calls().find((call) => call.includes('--reason'))).toContain('Duplicate of #12.')
      })

      it('posts the comment in the call that closes, and never in a call of its own: one call of gh, one comment', async () => {
        const ok = await box.run(['close-duplicate', '13', '--of', '12', '--comment', 'c'], { OLD_GH: '1' })
        expect(ok.code).toBe(0)
        const refused = await box.run(['close-duplicate', '14', '--of', '12', '--comment', 'c'], { OLD_GH: '1', CLOSE_FAILS: '1' })
        expect(refused.code).toBe(1)
        expect(box.calls().some((call) => call.startsWith('issue comment'))).toBe(false)
        expect(box.calls().filter((call) => call.includes('--reason'))).toEqual(['issue close 13 --reason not planned --comment c', 'issue close 14 --reason not planned --comment c'])
      })

      it('fails when the close itself is refused', async () => {
        const result = await box.run(['close-duplicate', '13', '--of', '12', '--comment', 'c'], { OLD_GH: '1', CLOSE_FAILS: '1' })
        expect(result.code).toBe(1)
        expect(result.stderr).toContain('could not close #13')
      })

      it('does not take every failure for an old gh: a refusal of the forge is not retried with a comment', async () => {
        const result = await box.run(['close-duplicate', '13', '--of', '12', '--comment', 'c'], { CLOSE_FAILS: '1' })
        expect(result.code).toBe(1)
        expect(box.calls().some((call) => call.startsWith('issue comment'))).toBe(false)
      })
    })
  })

  describe('find-tickets decides whom to believe itself, before any bound (#1523, B3)', () => {
    const stranger = (number: number, extra: Record<string, unknown> = {}) => issue(number, { author_association: 'NONE', user: { login: 'stranger' }, body: MARKER, ...extra })

    it('drops the tickets of authors who cannot write, however many and however large, reads to the end, and keeps the ticket of a maintainer', async () => {
      const big = `${MARKER}\n${'x'.repeat(70_000)}`
      box.fixture('page-1.json', [issue(900, { body: `${MARKER}\n` }), ...Array.from({ length: 99 }, (_, index) => stranger(899 - index, { body: index < 30 ? big : MARKER }))])
      for (let page = 2; page <= 7; page++)
        box.fixture(
          `page-${page}.json`,
          Array.from({ length: 100 }, (_, index) => stranger(1000 - page * 100 - index))
        )
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.complete).toBe(true)
      expect(answer.tickets.map((ticket: { number: number }) => ticket.number)).toEqual([900])
      expect(answer.ignoredTotal).toBe(99 + 600)
      expect(answer.ignored.length).toBeLessThanOrEqual(50)
      expect(answer.ignored[0]).toEqual({ number: 899, author: 'stranger' })
      expect(result.stdout.length).toBeLessThan(20_000)
    })

    it('keeps the tickets of maintainers whole, together larger than the arguments of a command can carry (one argument is at most 128 KiB on Linux, all of them 1 MiB on macOS)', async () => {
      const body = (n: number) => `${MARKER}\n${n}${'y'.repeat(60_000)}`
      const numbers = Array.from({ length: 20 }, (_, index) => 100 - index)
      box.fixture(
        'page-1.json',
        numbers.map((number) => issue(number, { body: body(number) }))
      )
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.tickets.map((ticket: { number: number; body: string }) => [ticket.number, ticket.body.length])).toEqual(numbers.map((number) => [number, body(number).length]))
    })

    it('keeps whole a ticket of the account it runs as, whoever the repository believes, and drops the ticket of any other stranger', async () => {
      box.fixture('page-1.json', [issue(9, { author_association: 'NONE', user: { login: 'dev-account' }, body: MARKER }), stranger(8)])
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(answer.viewer).toBe('dev-account')
      expect(answer.tickets).toHaveLength(1)
      expect(answer.tickets[0]).toMatchObject({ number: 9, authorAssociation: 'NONE', author: 'dev-account', body: MARKER })
      expect(answer.ignored).toEqual([{ number: 8, author: 'stranger' }])
    })

    it('says which account it runs as, and null when it cannot tell, in which case it keeps no stranger', async () => {
      box.fixture('page-1.json', [issue(9, { author_association: 'NONE', user: { login: 'dev-account' }, body: MARKER })])
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'], { USER_FAILS: '1' })).stdout)
      expect(answer.viewer).toBeNull()
      expect(answer.tickets).toEqual([])
      expect(answer.ignored).toEqual([{ number: 9, author: 'dev-account' }])
    })

    it('reads the permission of the author of each ticket it keeps, once per author, never for an owner, and null when the API says nothing', async () => {
      box.fixture('permission-member-w.json', { permission: 'write', role_name: 'write' })
      box.fixture('permission-reader.json', { permission: 'read', role_name: 'read' })
      box.fixture('page-1.json', [
        issue(5, { body: MARKER }),
        issue(4, { body: MARKER, user: { login: 'member-w' }, author_association: 'MEMBER' }),
        issue(3, { body: MARKER, user: { login: 'reader' }, author_association: 'COLLABORATOR' }),
        issue(2, { body: MARKER, user: { login: 'unknown-one' }, author_association: 'COLLABORATOR' })
      ])
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(answer.tickets.map((ticket: { number: number; authorPermission: string | null }) => [ticket.number, ticket.authorPermission])).toEqual([
        [5, null],
        [4, 'write'],
        [3, 'read'],
        [2, null]
      ])
      const lookups = box.calls().filter((call) => call.includes('/permission'))
      expect(lookups).toHaveLength(3)
      expect(lookups.some((call) => call.includes('/maintainer/'))).toBe(false)
    })

    it('reads no permission for a login it cannot be sure of, and for no more than twenty authors', async () => {
      const authors = Array.from({ length: 25 }, (_, index) => `author-${index}`)
      box.fixture(
        'page-1.json',
        authors.map((login, index) => issue(100 - index, { body: MARKER, user: { login }, author_association: 'COLLABORATOR' }))
      )
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(answer.tickets).toHaveLength(25)
      expect(box.calls().filter((call) => call.includes('/permission'))).toHaveLength(20)
      expect(answer.tickets.slice(20).every((ticket: { authorPermission: unknown }) => ticket.authorPermission === null)).toBe(true)
      box.fixture('page-1.json', [
        issue(7, { body: MARKER, user: { login: 'a/../../b' }, author_association: 'COLLABORATOR' }),
        issue(6, { body: MARKER, user: { login: 'app[bot]' }, author_association: 'COLLABORATOR' })
      ])
      const before = box.calls().length
      const again = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(again.tickets.map((ticket: { authorPermission: unknown }) => ticket.authorPermission)).toEqual([null, null])
      expect(
        box
          .calls()
          .slice(before)
          .filter((call) => call.includes('/permission'))
      ).toEqual([])
    })

    it('reads the permission of the author of the one ticket it reads', async () => {
      box.fixture('issue-7.json', issue(7, { body: MARKER, user: { login: 'reader' }, author_association: 'COLLABORATOR' }))
      box.fixture('permission-reader.json', { permission: 'read' })
      const answer = JSON.parse((await box.run(['find-tickets', '--ticket', '7'])).stdout)
      expect(answer.tickets[0]).toMatchObject({ number: 7, author: 'reader', authorPermission: 'read' })
    })

    it('bounds the list of the tickets it dropped, and counts them all', async () => {
      box.fixture(
        'page-1.json',
        Array.from({ length: 80 }, (_, index) => stranger(500 - index))
      )
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(answer.ignored).toHaveLength(50)
      expect(answer.ignoredTotal).toBe(80)
      expect(answer.tickets).toEqual([])
    })

    it('says the list is not complete when more tickets are kept than an answer holds', async () => {
      box.fixture(
        'page-1.json',
        Array.from({ length: 100 }, (_, index) => issue(2000 - index, { body: MARKER }))
      )
      for (let page = 2; page <= 6; page++)
        box.fixture(
          `page-${page}.json`,
          Array.from({ length: 100 }, (_, index) => issue(2000 - page * 100 - index, { body: MARKER }))
        )
      box.fixture('page-7.json', [issue(5, { body: MARKER })])
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:'])).stdout)
      expect(answer.complete).toBe(false)
      expect(answer.tickets).toHaveLength(500)
    })
  })

  describe('find-tickets reads the open tickets by cursor, and the closed ones, or all, by page (#1523, M4, round 4)', () => {
    it.each([
      ['closed', 'state=closed&sort=created'],
      ['all', 'state=all&sort=created']
    ])('asks the forge for the %s tickets only, by page of the list', async (state, query) => {
      box.fixture('page-1.json', [issue(3, { body: MARKER, state: 'closed' }), issue(2, { body: MARKER })])
      const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', state])).stdout)
      expect(box.calls().some((call) => call.includes(query))).toBe(true)
      expect(answer.tickets.map((ticket: { number: number }) => ticket.number)).toEqual(state === 'closed' ? [3] : [3, 2])
    })

    describe('the open tickets, by cursor: an issue that closes while the pages are read moves no page, and a pull request is no issue', () => {
      const opens = (calls: string[]): string[] => calls.filter((call) => call.includes('states: OPEN'))

      it('asks for the open issues of the repository, newest first, and never for a page of the REST list', async () => {
        box.fixture('open-first.json', openPage([node(3, { body: MARKER }), node(2, { body: 'x' })], null))
        const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open'])
        expect(result.code).toBe(0)
        const answer = JSON.parse(result.stdout)
        expect(answer.complete).toBe(true)
        expect(answer.tickets).toEqual([
          {
            number: 3,
            state: 'open',
            stateReason: null,
            title: 'Issue 3',
            body: MARKER,
            authorAssociation: 'OWNER',
            author: 'maintainer',
            authorPermission: null,
            createdAt: '2026-12-23T05:17:00Z',
            updatedAt: '2026-12-23T06:00:00Z'
          }
        ])
        const calls = box.calls()
        expect(opens(calls)).toHaveLength(1)
        expect(opens(calls)[0]).toContain('orderBy: {field: CREATED_AT, direction: DESC}')
        expect(opens(calls)[0]).toContain('-f owner=FakeOrg -f name=FakeRepo')
        expect(opens(calls)[0]).not.toContain('-f after=')
        expect(calls.some((call) => call.includes('issues?'))).toBe(false)
      })

      it('follows the cursor of each page to the page that has no next one, and says the list is complete', async () => {
        box.fixture('open-first.json', openPage([node(9, { body: 'x' }), node(8, { body: MARKER })], 'Y3Vyc29yOjE='))
        box.fixture('open-Y3Vyc29yOjE=.json', openPage([node(3, { body: MARKER })], 'Y3Vyc29yOjI='))
        box.fixture('open-Y3Vyc29yOjI=.json', openPage([node(1, { body: 'x' })], null))
        const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open'])).stdout)
        expect(answer.complete).toBe(true)
        expect(answer.tickets.map((ticket: { number: number }) => ticket.number)).toEqual([8, 3])
        const asked = opens(box.calls())
        expect(asked).toHaveLength(3)
        expect(asked[1]).toContain('-f after=Y3Vyc29yOjE=')
        expect(asked[2]).toContain('-f after=Y3Vyc29yOjI=')
        // a page number is what an issue that closes moves: none is asked for
        expect(box.calls().join('\n')).not.toContain('page=')
      })

      it('stops after forty pages and says the list was not read to its end', async () => {
        for (let page = 1; page <= 45; page++) {
          const nodes = Array.from({ length: 100 }, (_, index) => node(10_000 - page * 100 - index, { body: page === 40 && index === 0 ? MARKER : 'x' }))
          box.fixture(page === 1 ? 'open-first.json' : `open-C${page - 1}.json`, openPage(nodes, `C${page}`))
        }
        const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open'])
        expect(result.code).toBe(0)
        const answer = JSON.parse(result.stdout)
        expect(answer.complete).toBe(false)
        expect(answer.tickets).toHaveLength(1)
        expect(opens(box.calls())).toHaveLength(40)
      })

      it('fails, and never ends the list, when a next page comes with no usable cursor', async () => {
        for (const cursor of ['', '$(touch pwned)', 'a b', 'x'.repeat(201)]) {
          box.fixture('open-first.json', { data: { repository: { issues: { pageInfo: { hasNextPage: true, endCursor: cursor }, nodes: [node(3, { body: MARKER })] } } } })
          const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open'])
          expect([cursor.slice(0, 20), result.code, result.stdout]).toEqual([cursor.slice(0, 20), 1, ''])
        }
        box.fixture('open-first.json', { data: { repository: { issues: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } })
        expect((await box.run(['find-tickets', '--contains', 'x', '--state', 'open'])).code).toBe(1)
        expect(existsSync(path.join(box.dir, 'pwned'))).toBe(false)
      })

      it.each([
        ['an answer that holds no issues', { data: { repository: null } }],
        ['an answer that is an error', { errors: [{ message: 'Resource not accessible' }] }],
        // exit 0 and a part of the answer: a list cut short would read as the whole list, and a ticket would be created beside the one it left out
        ['the issues beside an error', { ...openPage([node(3, { body: MARKER })], null), errors: [{ message: 'Resource limits exceeded' }] }],
        ['the issues and an empty list of errors', { ...openPage([node(3, { body: MARKER })], null), errors: [] }],
        ['issues with no pageInfo', { data: { repository: { issues: { nodes: [node(3, { body: MARKER })] } } } }],
        ['issues with a pageInfo that says nothing about a next page', { data: { repository: { issues: { pageInfo: {}, nodes: [node(3, { body: MARKER })] } } } }],
        ['a list and not an object', [openPage([], null)]]
      ])('fails when the forge gives %s', async (_what, answer) => {
        box.fixture('open-first.json', answer)
        const result = await box.run(['find-tickets', '--contains', 'x', '--state', 'open'])
        expect(result.code).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('invalid issue list response')
      })

      it('fails, with no answer on its standard output, when the forge does not answer', async () => {
        const result = await box.run(['find-tickets', '--contains', 'x', '--state', 'open'], { GRAPHQL_FAILS: '1' })
        expect(result.code).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('could not list the issues')
      })

      it('limits the issues to what was updated since a time', async () => {
        box.fixture('open-first.json', openPage([node(4, { body: MARKER, updatedAt: '2026-12-23T06:00:00Z' }), node(3, { body: MARKER, updatedAt: '2026-12-23T04:00:00Z' })], null))
        const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open', '--since', '2026-12-23T05:00:00Z'])).stdout)
        expect(opens(box.calls())[0]).toContain('-f since=2026-12-23T05:00:00Z')
        expect(answer.tickets.map((ticket: { number: number }) => ticket.number)).toEqual([4])
      })

      it('judges the author before any bound, as it does for the list: a stranger is only counted, the account it runs as is kept, a bot has its suffix', async () => {
        box.fixture(
          'open-first.json',
          openPage(
            [
              node(7, { body: MARKER, author: { login: 'stranger', __typename: 'User' }, authorAssociation: 'NONE' }),
              node(6, { body: MARKER, author: { login: 'dev-account', __typename: 'User' }, authorAssociation: 'NONE' }),
              node(5, { body: MARKER, author: { login: 'release-bot', __typename: 'Bot' }, authorAssociation: 'COLLABORATOR' }),
              node(4, { body: MARKER, author: null, authorAssociation: 'NONE' })
            ],
            null
          )
        )
        const answer = JSON.parse((await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'open'])).stdout)
        expect(answer.viewer).toBe('dev-account')
        expect(answer.tickets.map((ticket: { number: number; author: string | null }) => [ticket.number, ticket.author])).toEqual([
          [6, 'dev-account'],
          [5, 'release-bot[bot]']
        ])
        expect(answer.ignored).toEqual([
          { number: 7, author: 'stranger' },
          { number: 4, author: null }
        ])
        expect(answer.ignoredTotal).toBe(2)
      })
    })

    it.each(['', 'opened', 'OPEN', 'open&per_page=1'])('refuses --state %j', async (state) => {
      const result = await box.run(['find-tickets', '--contains', 'x', '--state', state])
      expect(result.code).toBe(1)
      expect(box.calls().filter((call) => call.startsWith('api'))).toEqual([])
    })

    it('takes no state to read one ticket', async () => {
      expect((await box.run(['find-tickets', '--ticket', '7', '--state', 'open'])).code).toBe(1)
    })

    it('reads the list of every state, when it is asked for, in the order of creation', async () => {
      box.fixture('page-1.json', [issue(3, { body: MARKER, state: 'closed' }), issue(2, { body: MARKER })])
      await box.run(['find-tickets', '--contains', 'sf-security-advisory:', '--state', 'all'])
      expect(box.calls().filter((call) => call.includes('issues?'))).toEqual(['api repos/FakeOrg/FakeRepo/issues?state=all&sort=created&direction=desc&per_page=100&page=1'])
    })
  })

  describe('find-tickets --ticket --with-edits: what the forge recorded of the saves of the body (#1523, P3)', () => {
    const EDITS = (nodes: unknown[]) => ({ data: { repository: { issue: { userContentEdits: { nodes } } } } })

    it('answers the time and the whole body of each save, after the ticket, and no account', async () => {
      box.fixture('issue-7.json', issue(7, { body: MARKER }))
      // as GitHub records them: the first save of an issue is recorded twice, with the same `createdAt`, the second entry holding the body it replaced, with its own `editedAt`
      box.fixture(
        'edits.json',
        EDITS([
          { createdAt: '2026-12-23T06:10:00Z', editedAt: '2026-12-23T06:10:00Z', editor: { login: 'zoe' }, diff: 'a rollout plan' },
          { createdAt: '2026-12-23T06:10:00Z', editedAt: '2026-12-23T05:17:00Z', editor: { login: 'maintainer' }, diff: 'the body of the issue when it was opened' },
          { createdAt: '2026-12-23T06:00:00Z', editedAt: null, editor: null, diff: null }
        ])
      )
      const result = await box.run(['find-tickets', '--ticket', '7', '--with-edits'])
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.tickets[0]).toMatchObject({ number: 7, author: 'maintainer' })
      // `editedAt` is the time of the save: the two entries of the first save have the same `createdAt` and two times; with no `editedAt`, the time is `createdAt`
      expect(answer.tickets[0].edits).toEqual([
        { at: '2026-12-23T06:10:00Z', diff: 'a rollout plan' },
        { at: '2026-12-23T05:17:00Z', diff: 'the body of the issue when it was opened' },
        { at: '2026-12-23T06:00:00Z', diff: '' }
      ])
      const calls = box.calls()
      expect(calls.findIndex((call) => call.includes('issues/7'))).toBeLessThan(calls.findIndex((call) => call.startsWith('api graphql')))
      // the account is not asked for
      expect(calls.find((call) => call.startsWith('api graphql'))).toContain('nodes { createdAt editedAt diff }')
      expect(calls.find((call) => call.startsWith('api graphql'))).not.toContain('editor')
    })

    it.each([
      ['the forge does not answer', { GRAPHQL_FAILS: '1' }, undefined],
      ['the forge knows no such issue', {}, { data: { repository: { issue: null } } }],
      ['the answer holds an error and no issue', {}, { errors: [{ message: 'Resource not accessible' }] }],
      ['the answer holds an error beside a part of the history', {}, { ...EDITS([{ createdAt: '2026-12-23T06:10:00Z', editedAt: null, diff: 'a part' }]), errors: [{ message: 'timeout' }] }]
    ])('answers the ticket, and null for the history, when %s', async (_what, env, edits) => {
      box.fixture('issue-7.json', issue(7, { body: MARKER }))
      if (edits !== undefined) box.fixture('edits.json', edits)
      const result = await box.run(['find-tickets', '--ticket', '7', '--with-edits'], env)
      expect(result.code).toBe(0)
      const answer = JSON.parse(result.stdout)
      expect(answer.tickets[0]).toMatchObject({ number: 7 })
      expect(answer.tickets[0].edits).toBeNull()
    })

    it('keeps the whole body of a save, whatever its size: it is what the body this run wrote is compared with', async () => {
      box.fixture('issue-7.json', issue(7, { body: MARKER }))
      const body = `${'a line of a ticket\n'.repeat(3000)}end`
      box.fixture('edits.json', EDITS([{ createdAt: '2026-12-23T06:10:00Z', editedAt: '2026-12-23T06:10:00Z', diff: body }]))
      const answer = JSON.parse((await box.run(['find-tickets', '--ticket', '7', '--with-edits'])).stdout)
      expect(answer.tickets[0].edits[0].diff).toBe(body)
    })

    it('asks for the history only when it is asked for: a read before a write is not made longer by it', async () => {
      box.fixture('issue-7.json', issue(7, { body: MARKER }))
      const answer = JSON.parse((await box.run(['find-tickets', '--ticket', '7'])).stdout)
      expect(answer.tickets[0]).not.toHaveProperty('edits')
      expect(box.calls().some((call) => call.includes('graphql'))).toBe(false)
    })

    it('is the history of one ticket: it refuses a search with it', async () => {
      const result = await box.run(['find-tickets', '--contains', 'x', '--with-edits'])
      expect(result.code).toBe(1)
      expect(box.calls().filter((call) => call.startsWith('api'))).toEqual([])
    })
  })

  describe('the folder of a run is removed whatever its path holds (#1523, A3)', () => {
    it.each(["a'b", "a'; touch PWNED; '", 'a b$(touch PWNED)'])('removes the folder in %j, and runs nothing with its name', async (name) => {
      const root = path.join(box.dir, name)
      mkdirSync(root)
      // the folder is made where TMPDIR says, whatever the system `mktemp` does with a path of that shape
      writeFileSync(path.join(box.dir, 'bin', 'mktemp'), '#!/bin/bash\nexec /usr/bin/mktemp -d "$TMPDIR/run.XXXXXX"\n', { mode: 0o755 })
      box.fixture('page-1.json', [issue(4, { body: MARKER })])
      const result = await box.run(['find-tickets', '--contains', 'sf-security-advisory:'], { TMPDIR: root })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout).tickets).toHaveLength(1)
      expect(readdirSync(root)).toEqual([])
      expect(existsSync(path.join(box.dir, 'PWNED'))).toBe(false)
    })
  })
})
