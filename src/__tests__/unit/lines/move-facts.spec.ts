import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { parseTicketFacts, readPresence, readPresenceUpTo, readTicketFacts } from '../../../lines/move-facts'

// #1439 — what `sf workflow line move` reads of a ticket, through the workflow CLI of the project: one JSON object of facts, and the verdict of work-present
// per line. The contract is strict: an answer that is something else than the object is a failure, never a ticket with no pull request.

const sha = (seed: string): string => seed.repeat(40).slice(0, 40)

const FACTS = {
  ticket: { number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.8.0', labels: ['complexity: medium'] },
  openPullRequests: [{ number: 50, title: 'feat(#42): add', head: 'feature/42-add', base: 'milestone/1.7.0', draft: true, crossRepository: false, url: 'https://github.com/example/lines/pull/50' }],
  mergedPullRequests: [{ number: 40, head: 'feature/42-first', base: 'develop', mergedAt: '2026-12-10T09:00:00Z', mergeCommit: sha('e'), patchId: sha('d') }],
  children: [{ number: '43', title: 'Child', status: 'In progress', bundled: true, milestone: 'v1.7.0' }]
}

const parse = (value: unknown, ticket = '42') => parseTicketFacts(typeof value === 'string' ? value : JSON.stringify(value), ticket)
const detailOf = (result: ReturnType<typeof parse>): string => (result.ok ? '' : result.detail)

describe('parseTicketFacts (#1439)', () => {
  it('reads the facts of a ticket, its pull requests and its children', () => {
    const result = parse(FACTS)
    expect(result.ok).toBe(true)
    expect(result.ok && result.facts).toEqual({
      ticket: { number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.8.0', labels: ['complexity: medium'] },
      openPullRequests: FACTS.openPullRequests,
      mergedPullRequests: FACTS.mergedPullRequests,
      children: FACTS.children
    })
  })

  it('reads a ticket that has nothing yet: no status, no type, no milestone, no pull request, no child', () => {
    const result = parse({ ticket: { ...FACTS.ticket, status: null, issueType: null, milestone: null, labels: [] }, openPullRequests: [], mergedPullRequests: [], children: [] })
    expect(result.ok && result.facts.ticket).toMatchObject({ status: null, issueType: null, milestone: null, labels: [] })
  })

  it('reads a merged pull request whose patch id could not be computed as null, and a child with no status or milestone', () => {
    const result = parse({ ...FACTS, mergedPullRequests: [{ ...FACTS.mergedPullRequests[0], patchId: null }], children: [{ ...FACTS.children[0], status: null, milestone: null }] })
    expect(result.ok && result.facts.mergedPullRequests[0].patchId).toBeNull()
    expect(result.ok && result.facts.children[0]).toMatchObject({ status: null, milestone: null })
  })

  it('refuses an answer about another ticket: it is never a fact of the ticket asked for', () => {
    expect(detailOf(parse(FACTS, '43'))).toBe('the facts are about ticket "42", not 43')
  })

  it.each([
    ['not JSON', 'oops', 'the facts of the ticket are not JSON'],
    ['an empty answer', '', 'the facts of the ticket are not JSON'],
    ['a list', '[]', 'the facts of the ticket are not an object with a ticket'],
    ['no ticket', '{}', 'the facts of the ticket are not an object with a ticket'],
    ['a ticket with a number that is a number', { ...FACTS, ticket: { ...FACTS.ticket, number: 42 } }, 'the facts are about ticket 42, not 42'],
    ['a ticket with no title', { ...FACTS, ticket: { ...FACTS.ticket, title: undefined } }, 'the ticket has no title'],
    ['a state that is not open or closed', { ...FACTS, ticket: { ...FACTS.ticket, state: 'merged' } }, 'the ticket has state "merged", not "open" or "closed"'],
    ['a milestone that is a number', { ...FACTS, ticket: { ...FACTS.ticket, milestone: 7 } }, 'the ticket has milestone 7, which is neither text nor null'],
    ['labels that are not text', { ...FACTS, ticket: { ...FACTS.ticket, labels: [1] } }, 'the labels of the ticket are not a list of text'],
    ['no list of open pull requests', { ...FACTS, openPullRequests: null }, 'openPullRequests is not a list'],
    ['an open pull request with no number', { ...FACTS, openPullRequests: [{ ...FACTS.openPullRequests[0], number: 0 }] }, 'open pull request 1 has no number'],
    ['an open pull request with no base', { ...FACTS, openPullRequests: [{ ...FACTS.openPullRequests[0], base: '' }] }, 'open pull request 1 (#50) has no head or no base branch'],
    ['an open pull request with no url', { ...FACTS, openPullRequests: [{ ...FACTS.openPullRequests[0], url: 1 }] }, 'open pull request 1 (#50) has no title or no url'],
    [
      'an open pull request that does not say if it is a draft',
      { ...FACTS, openPullRequests: [{ ...FACTS.openPullRequests[0], draft: 'yes' }] },
      'open pull request 1 (#50) does not say whether it is a draft or comes from a fork'
    ],
    ['no list of merged pull requests', { ...FACTS, mergedPullRequests: {} }, 'mergedPullRequests is not a list'],
    ['a merged pull request with a date that is not one', { ...FACTS, mergedPullRequests: [{ ...FACTS.mergedPullRequests[0], mergedAt: 'soon' }] }, 'merged pull request 1 (#40) has no merge date'],
    [
      'a merged pull request with a merge commit that is a name',
      { ...FACTS, mergedPullRequests: [{ ...FACTS.mergedPullRequests[0], mergeCommit: 'main' }] },
      'merged pull request 1 (#40) has no merge commit'
    ],
    [
      'a patch id that is not one',
      { ...FACTS, mergedPullRequests: [{ ...FACTS.mergedPullRequests[0], patchId: 'abc' }] },
      'merged pull request 1 (#40) has patchId "abc", which is not a patch id or null'
    ],
    ['no list of children', { ...FACTS, children: 'none' }, 'children is not a list'],
    ['a child with a number that is not a ticket', { ...FACTS, children: [{ ...FACTS.children[0], number: '0' }] }, 'child 1 has no ticket number'],
    ['a child that does not say if it is bundled', { ...FACTS, children: [{ ...FACTS.children[0], bundled: null }] }, "child 1 (#43) does not say whether it is bundled into its parent's pull request"]
  ])('refuses %s', (_name, answer, detail) => {
    expect(detailOf(parse(answer))).toBe(detail)
  })
})

// #1575 — the facts of a ticket named by a key, whose children are named by a key of the project too
describe('parseTicketFacts in key style (#1575)', () => {
  const key = { style: 'key', projectKey: 'PROJ' } as const
  const child = { number: 'PROJ-43', title: 'Child', status: 'In progress', bundled: true, milestone: 'v1.7.0' }
  const facts = (over: object = {}) => ({ ...FACTS, ticket: { ...FACTS.ticket, number: 'PROJ-42' }, children: [{ ...child, ...over }] })
  const read = (value: unknown, ticket = 'PROJ-42') => parseTicketFacts(JSON.stringify(value), ticket, key)

  it('reads the ticket and its children', () => {
    const result = read(facts())
    expect(result.ok && [result.facts.ticket.number, result.facts.children]).toEqual(['PROJ-42', [child]])
  })

  it('refuses an answer about another ticket', () => {
    expect(detailOf(read(facts(), 'PROJ-4'))).toBe('the facts are about ticket "PROJ-42", not PROJ-4')
  })

  it.each(['43', '#43', 'OTHER-43', 'proj-43', 'PROJ-0', 'PROJ-43 x'])('refuses a child named %j', (number) => {
    expect(detailOf(read(facts({ number })))).toBe('child 1 has no ticket number')
  })

  it('refuses a child named by a key in number style', () => {
    expect(detailOf(parse({ ...FACTS, children: [child] }))).toBe('child 1 has no ticket number')
  })

  it.each([
    [{ title: 1 }, 'has no title'],
    [{ status: 1 }, 'has a status that is neither text nor null'],
    [{ bundled: null }, "does not say whether it is bundled into its parent's pull request"],
    [{ milestone: 1 }, 'has a milestone that is neither text nor null']
  ])('names a child by its key, or by its number, when it refuses %j', (over, what) => {
    expect(detailOf(read(facts(over)))).toBe(`child 1 (PROJ-43) ${what}`)
    expect(detailOf(parse({ ...FACTS, children: [{ ...FACTS.children[0], ...over }] }))).toBe(`child 1 (#43) ${what}`)
  })
})

describe('the facts and the presence of the work, through the workflow CLI of the project (#1439)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-move-facts-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** Writes the workflow CLI of the project: `body` is the bash that answers `$1` (the verb). */
  const cli = (body: string): void => {
    const dir = path.join(root, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'workflow-cli.sh'), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(path.join(dir, 'workflow-cli.sh'), 0o755)
  }
  const facts = (over: object = FACTS): string => `cat <<'JSON'\n${JSON.stringify(over)}\nJSON`

  describe('readTicketFacts', () => {
    it('reads the facts the verb prints, and asks for the ticket by its number', async () => {
      cli(`[ "$1 $2" = "ticket-facts 42" ] || exit 9\n${facts()}`)
      const read = await readTicketFacts(root, '42', { timeoutMs: 5000 })
      expect(read.ok && read.facts.ticket.title).toBe('Add the thing')
    })

    it('says the project has no workflow skill when the script is missing', async () => {
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({
        ok: false,
        reason: 'unsupported',
        detail: 'no workflow skill in this project (.claude/skills/sf-workflow/workflow-cli.sh is missing)'
      })
    })

    it('says a skill that does not know the verb is older than the CLI, and names sf update', async () => {
      cli('echo "Unknown command: ticket-facts" >&2\nexit 1')
      const read = await readTicketFacts(root, '42', { timeoutMs: 5000 })
      expect(read).toMatchObject({ ok: false, reason: 'unsupported', remediation: expect.stringContaining('sf update') })
      expect(!read.ok && read.detail).toContain('does not know ticket-facts')
    })

    it.each([
      "The 'jira' adapter does not read tickets and milestones for ticket-facts yet.",
      "The 'jira' adapter does not implement reading a ticket back (ticket-facts) yet.",
      "✗ The 'jira' adapter does not declare 'get-labels', which ticket-facts reads through."
    ])('reads exit 2 as a tool that cannot when the CLI says "%s"', async (refusal) => {
      cli(`echo "${refusal}" >&2\necho "second line" >&2\nexit 2`)
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({ ok: false, reason: 'unsupported', detail: refusal })
    })

    it('reads any other exit 2 as a tool that cannot be read (#1619), and any other failure as a failure, with the first line of what it said', async () => {
      cli('echo "✗ The \'jira\' adapter declares contract 99." >&2\necho "second line" >&2\nexit 2')
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({
        ok: false,
        reason: 'failed',
        detail: "✗ The 'jira' adapter declares contract 99.",
        remediation: expect.stringContaining('sf status')
      })
      cli('echo "HTTP 502" >&2\nexit 1')
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({ ok: false, reason: 'failed', detail: 'HTTP 502' })
      cli('exit 1')
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({ ok: false, reason: 'failed', detail: 'the call exited with status 1' })
    })

    it('never takes an answer that is not the object for a ticket with no pull request', async () => {
      cli('echo "no facts today"')
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toEqual({ ok: false, reason: 'failed', detail: 'the facts of the ticket are not JSON' })
      cli(facts({ ...FACTS, ticket: { ...FACTS.ticket, number: '7' } }))
      expect(await readTicketFacts(root, '42', { timeoutMs: 5000 })).toMatchObject({ ok: false, reason: 'failed', detail: 'the facts are about ticket "7", not 42' })
    })
  })

  describe('readPresence', () => {
    it('reads exit 0 as present, 1 as absent, and anything else as unknown', async () => {
      cli('[ "$1 $2 $3" = "work-present 42 milestone/1.8.0" ] || exit 9\nexit 0')
      expect(await readPresence(root, '42', 'milestone/1.8.0', { timeoutMs: 5000 })).toEqual({ branch: 'milestone/1.8.0', verdict: 'present' })
      cli('exit 1')
      expect(await readPresence(root, '42', 'develop', { timeoutMs: 5000 })).toEqual({ branch: 'develop', verdict: 'absent' })
      for (const status of [2, 3, 9, 127]) {
        cli(`exit ${status}`)
        expect(await readPresence(root, '42', 'develop', { timeoutMs: 5000 })).toEqual({ branch: 'develop', verdict: 'unknown' })
      }
    })

    it('cannot tell when the project has no workflow skill', async () => {
      expect(await readPresence(root, '42', 'develop', { timeoutMs: 5000 })).toEqual({ branch: 'develop', verdict: 'unknown' })
    })

    // the lines are asked one after the other: the merged pull requests read with the facts are handed over, so that none of the calls lists them again
    it('hands the merged pull requests it was given to work-present, and nothing more otherwise', async () => {
      cli('[ "$1 $2 $3 $4 $5" = "work-present 42 develop --merged-from /tmp/merged.json" ] || exit 9\nexit 0')
      expect(await readPresence(root, '42', 'develop', { timeoutMs: 5000, mergedFile: '/tmp/merged.json' })).toEqual({ branch: 'develop', verdict: 'present' })
      cli('[ "$#" = 3 ] || exit 9\nexit 0')
      expect(await readPresence(root, '42', 'develop', { timeoutMs: 5000 })).toEqual({ branch: 'develop', verdict: 'present' })
    })

    it('hands it to every line that readPresenceUpTo asks', async () => {
      cli('[ "$4 $5" = "--merged-from /tmp/merged.json" ] || exit 9\nexit 1')
      expect((await readPresenceUpTo(root, '42', ['develop', 'milestone/1.7.0'], { timeoutMs: 5000, mergedFile: '/tmp/merged.json' })).map((entry) => entry.verdict)).toEqual(['absent', 'absent'])
    })
  })

  describe('readPresenceUpTo', () => {
    const lines = ['master', 'develop', 'milestone/1.7.0', 'milestone/1.8.0']
    // the work is on develop and the lines after it: work-present says absent before, present from there
    const verdicts = (answers: Record<string, number>): string =>
      `case "$3" in\n${Object.entries(answers)
        .map(([branch, code]) => `  ${branch}) exit ${code} ;;`)
        .join('\n')}\n  *) exit 9 ;;\nesac`

    it('asks the lines in release order and stops at the first that has the work', async () => {
      cli(verdicts({ master: 1, develop: 1, 'milestone/1.7.0': 0, 'milestone/1.8.0': 0 }))
      expect(await readPresenceUpTo(root, '42', lines, { timeoutMs: 5000 })).toEqual([
        { branch: 'master', verdict: 'absent' },
        { branch: 'develop', verdict: 'absent' },
        { branch: 'milestone/1.7.0', verdict: 'present' }
      ])
    })

    it('stops at a line it cannot tell about: a later line says nothing of an earlier one', async () => {
      cli(verdicts({ master: 1, develop: 2, 'milestone/1.7.0': 0, 'milestone/1.8.0': 0 }))
      expect(await readPresenceUpTo(root, '42', lines, { timeoutMs: 5000 })).toEqual([
        { branch: 'master', verdict: 'absent' },
        { branch: 'develop', verdict: 'unknown' }
      ])
    })

    it('asks every line when none has the work', async () => {
      cli(verdicts({ master: 1, develop: 1, 'milestone/1.7.0': 1, 'milestone/1.8.0': 1 }))
      expect((await readPresenceUpTo(root, '42', lines, { timeoutMs: 5000 })).map((entry) => entry.verdict)).toEqual(['absent', 'absent', 'absent', 'absent'])
    })
  })
})
