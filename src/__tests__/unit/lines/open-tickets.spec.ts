import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { WORKFLOW_SKILL_DIR } from '../../../installers/workflow-skill.installer'
import { TICKET_ID_PATTERN, parseOpenTickets, workflowCliOpenTicketSource } from '../../../lines/open-tickets'

// #1436 (FR-LINES-005) — the gate of a line reads the open tickets of a milestone through the adapter contract of the ticket tool
// (`workflow-cli.sh milestone open-tickets <title> --json`), never from GitHub. Every way that call can answer has a name, and a
// call that cannot say exactly what is open is never read as "nothing is open".

const TICKETS = [
  { ticket: '1450', title: 'Fix the gate', url: 'https://example.test/issues/1450', parent: '1431' },
  { ticket: 'ABC-12', title: 'Document it', url: null, parent: null }
]

describe('parseOpenTickets', () => {
  it('reads the contract: an array of { ticket, title, url, parent }', () => {
    expect(parseOpenTickets(JSON.stringify(TICKETS))).toEqual({ ok: true, tickets: TICKETS })
    expect(parseOpenTickets('[]')).toEqual({ ok: true, tickets: [] })
  })

  it('accepts a url that is null, and a parent that is null', () => {
    const only = { ticket: '7', title: 'x', url: null, parent: null }
    expect(parseOpenTickets(JSON.stringify([only]))).toEqual({ ok: true, tickets: [only] })
  })

  it('drops the fields the contract does not name', () => {
    expect(parseOpenTickets(JSON.stringify([{ ...TICKETS[0], labels: ['bug'], state: 'open' }]))).toEqual({ ok: true, tickets: [TICKETS[0]] })
  })

  it.each([
    ['not JSON', '#1450\tFix the gate', 'is not JSON'],
    ['an empty output', '', 'is not JSON'],
    ['an object', '{"ticket":"1"}', 'is not a JSON array'],
    ['an entry that is not an object', '["1450"]', 'ticket 1 is not an object'],
    ['a ticket that is a number', '[{"ticket":1450,"title":"t","url":null,"parent":null}]', 'ticket 1 has no ticket identifier'],
    ['no ticket', '[{"title":"t","url":null,"parent":null}]', 'ticket 1 has no ticket identifier'],
    ['an empty ticket', '[{"ticket":"","title":"t","url":null,"parent":null}]', 'ticket 1 has no ticket identifier'],
    ['a ticket that is a command', '[{"ticket":"1; rm -rf ~","title":"t","url":null,"parent":null}]', 'ticket 1 has no ticket identifier'],
    ['no title', '[{"ticket":"1","url":null,"parent":null}]', 'ticket 1 (1) has no title'],
    ['a url that is a number', '[{"ticket":"1","title":"t","url":7,"parent":null}]', 'has url 7, not a string or null'],
    ['no url', '[{"ticket":"1","title":"t","parent":null}]', 'has url undefined'],
    ['a parent that is a number', '[{"ticket":"1","title":"t","url":null,"parent":1431}]', 'has parent 1431, not a ticket identifier or null'],
    ['a parent that is an empty string', '[{"ticket":"1","title":"t","url":null,"parent":""}]', 'has parent "", not a ticket identifier or null'],
    ['no parent', '[{"ticket":"1","title":"t","url":null}]', 'has parent undefined']
  ])('refuses %s, and says what is wrong', (_name, output, detail) => {
    const result = parseOpenTickets(output)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.detail).toContain(detail)
  })

  it('names the entry that is wrong', () => {
    const result = parseOpenTickets(JSON.stringify([TICKETS[0], { ticket: '9', title: 't', url: null, parent: 5 }]))
    expect(result).toEqual({ ok: false, detail: expect.stringContaining('ticket 2 (9)') })
  })
})

describe('TICKET_ID_PATTERN', () => {
  it.each(['1436', 'ABC-12', 'PROJ_1.2', 'a'])('accepts %s', (id) => expect(TICKET_ID_PATTERN.test(id)).toBe(true))
  it.each(['', '-1', ' 1', '1 2', '1;2', '$(x)', "1'2", '1"2', 'a/b', '#1'])('refuses %j', (id) => expect(TICKET_ID_PATTERN.test(id)).toBe(false))
})

describe('workflowCliOpenTicketSource', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-lines-open-tickets-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** A workflow skill whose workflow-cli.sh is `body`: what the adapter behind it would do. */
  const withCli = (body: string): void => {
    const file = path.join(root, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(file, 0o755)
  }

  it('asks for the open tickets of the milestone by its title, as JSON, from the project root', async () => {
    withCli(`[ "$*" = "milestone open-tickets v1.6.0 --json" ] || { echo "unexpected arguments: $*" >&2; exit 9; }
[ "$(pwd -P)" = "$(cd '${root}' && pwd -P)" ] || { echo "wrong directory: $(pwd -P)" >&2; exit 9; }
printf '%s' '${JSON.stringify(TICKETS)}'`)

    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: true, tickets: TICKETS })
  })

  it('hands a title with a space or a quote in it to the CLI as one argument', async () => {
    withCli(`[ "$#" = "4" ] && [ "$3" = "v1.6 it's" ] || { echo "unexpected arguments: $#" >&2; exit 9; }
printf '[]'`)

    expect(await workflowCliOpenTicketSource(root).openTickets("v1.6 it's")).toEqual({ ok: true, tickets: [] })
  })

  it('reads an empty array as a milestone with nothing open', async () => {
    withCli(`printf '[]'`)

    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: true, tickets: [] })
  })

  it('is unsupported when the project has no workflow skill', async () => {
    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: false, reason: 'unsupported', detail: expect.stringContaining('no workflow skill in this project') })
  })

  it('is unsupported when the ticket tool has no milestones: the CLI refuses with exit 2', async () => {
    withCli(`echo "The 'jira' adapter does not implement milestones yet." >&2
exit 2`)

    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: false, reason: 'unsupported', detail: "The 'jira' adapter does not implement milestones yet." })
  })

  it('has failed when the call fails, with the first line of what it said', async () => {
    withCli(`echo "milestone open-tickets: could not read the open tickets of \\"v1.6.0\\" in Org/repo." >&2
echo "HTTP 502: bad gateway" >&2
exit 1`)

    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'milestone open-tickets: could not read the open tickets of "v1.6.0" in Org/repo.'
    })
  })

  it('has failed, and does not read an empty list, when the adapter answers something that is not the contract', async () => {
    withCli(`echo "#1450	Fix the gate"`)

    expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: false, reason: 'failed', detail: 'the list of open tickets is not JSON' })
  })

  it('has failed on a lagging index: the adapter exits 1 with nothing on stdout, which is never read as an empty list', async () => {
    withCli(`echo "milestone open-tickets: GitHub's issue index has not caught up with \\"v1.6.0\\"; run it again in a moment." >&2
exit 1`)

    const result = await workflowCliOpenTicketSource(root).openTickets('v1.6.0')

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toBe('failed')
    expect(result.ok ? '' : result.detail).toContain('has not caught up')
  })

  describe('a skill that predates `milestone open-tickets`', () => {
    // what the workflow CLI, or the adapter behind it, says of a subcommand it does not know
    it('is unsupported, with `sf update` as the way out', async () => {
      withCli(`echo "Unknown milestone subcommand: open-tickets" >&2
echo "Run: workflow-cli.sh milestone help" >&2
exit 1`)

      const result = await workflowCliOpenTicketSource(root).openTickets('v1.6.0')

      expect(result).toEqual({
        ok: false,
        reason: 'unsupported',
        detail: expect.stringContaining('does not know "milestone open-tickets"'),
        remediation: expect.stringContaining('sf update')
      })
      expect(result.ok ? '' : result.detail).toContain('Unknown milestone subcommand: open-tickets')
    })

    it('is told apart from a failure that merely mentions milestones', async () => {
      withCli(`echo "Unknown milestone subcommand: obliterate" >&2
exit 1`)

      expect(await workflowCliOpenTicketSource(root).openTickets('v1.6.0')).toEqual({ ok: false, reason: 'failed', detail: 'Unknown milestone subcommand: obliterate' })
    })
  })

  describe('a call that does not answer', () => {
    it('has failed when the call outlasts its bound, and says how long it waited and how to wait longer', async () => {
      withCli('exec sleep 30')

      const result = await workflowCliOpenTicketSource(root, { timeoutMs: 200 }).openTickets('v1.6.0')

      expect(result).toEqual({ ok: false, reason: 'failed', detail: 'the call did not answer within 0.2 s', remediation: expect.stringContaining('--timeout <seconds>') })
    })

    it('does not leave what the adapter started behind: the whole process group is killed', async () => {
      const pidFile = path.join(root, 'child.pid')
      withCli(`sleep 30 &
echo $! > '${pidFile}'
wait`)

      const result = await workflowCliOpenTicketSource(root, { timeoutMs: 300 }).openTickets('v1.6.0')
      expect(result.ok).toBe(false)

      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(pid).toBeGreaterThan(1)
      const alive = (): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      for (let waited = 0; alive() && waited < 2000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(alive()).toBe(false)
    })

    it('reads an answer that arrives within its bound', async () => {
      withCli(`printf '%s' '${JSON.stringify(TICKETS)}'`)

      expect(await workflowCliOpenTicketSource(root, { timeoutMs: 5000 }).openTickets('v1.6.0')).toEqual({ ok: true, tickets: TICKETS })
    })
  })

  it('reads the process environment unless one is given', async () => {
    withCli(`printf '[{"ticket":"1","title":"%s","url":null,"parent":null}]' "$LINES_SPEC_TITLE"`)

    const result = await workflowCliOpenTicketSource(root, { env: { ...process.env, LINES_SPEC_TITLE: 'from the environment' } }).openTickets('v1.6.0')

    expect(result).toEqual({ ok: true, tickets: [{ ticket: '1', title: 'from the environment', url: null, parent: null }] })
  })
})
