import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { stubDeclares } from '../../helpers/board-contract'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'
import records from '../../fixtures/adf/records.json'
import { modeOf } from '../../../srs/story-resync'
import {
  allowComments,
  buildSandbox,
  CLASSIC,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type Site,
  type SiteAnswer,
  type SiteComment,
  type SiteEvent,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-004 (#1578) — the text of a Jira ticket: `jira-cli.sh get-ticket` and `comment`. The site takes one write, a comment, and any other one fails the
// run (allowComments). `runOnSite` checks in every run that no private value came out, that no title was an argument and that no file was left.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const ROOT = path.resolve(__dirname, '../../../..')
const LIB = path.join(ROOT, 'scaffolds/skills-templates/tools/jira/lib')
const ISSUE = '/rest/api/3/issue/PROJ-12'
const READ = `GET ${ISSUE}?fields=project&failFast=true`
const SEND = `POST ${ISSUE}/comment`
const ALL = `GET ${ISSUE}?fields=summary,description,status,labels,project&properties=sf.workflow&failFast=true`
const page = (start: number): string => `GET ${ISSUE}/comment?startAt=${start}&maxResults=50&orderBy=created`
const LIMIT = 32767

const doc = (...content: unknown[]) => ({ version: 1, type: 'doc', content })
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const said = (text: string) => doc(paragraph(text))
const asCode = (text: string) => doc({ type: 'codeBlock', attrs: { language: 'markdown' }, content: [{ type: 'text', text }] })
// The text is in a file: given on stdin, one call in some hundreds never ends on macOS (#1579)
const adfOf = (markdown: string): unknown => {
  const file = path.join(sandbox.dir, 'adf-of.json')
  writeFileSync(file, JSON.stringify(markdown))
  return JSON.parse(execFileSync('jq', ['-c', '-L', LIB, 'include "adf"; to_adf', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
}

const issue = (change: Partial<SiteIssue> = {}): SiteIssue => ({
  summary: 'Sample ticket',
  status: '10003',
  type: '10011',
  labels: ['complexity:medium', 'ui'],
  properties: {},
  description: said('What it is about.'),
  ...change
})
const numbered = (count: number, from = 0): SiteComment[] => Array.from({ length: count }, (_, index) => ({ id: String(30001 + from + index), body: said(`comment ${from + index + 1}`) }))
const textsOf = (count: number): string[] => numbered(count).map((_, index) => `comment ${index + 1}`)
const siteWith = (change: Partial<SiteIssue> = {}): Site => ({ ...siteOf('team-managed', 'solo'), issues: { 'PROJ-12': issue(change), 'PROJ-4': issue() } })
const commentsOf = (site: Site): unknown[] => (site.issues['PROJ-12'].comments ?? []).map(({ body }) => body)

const before = (calls: Record<number, SiteEvent | ((site: Site) => void)>): Site['before'] => {
  return (call, site) => {
    const event = calls[call]
    if (typeof event !== 'function') return event
    event(site)
  }
}

interface Ticket {
  boardStatus: string | null
  title: string
  body: string
  comments: { body: string; authorAssociation: unknown }[]
}
const get = (site: Site, flags: string[] = ['--json'], env: Record<string, string> = CLASSIC): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), ['get-ticket', 'PROJ-12', ...flags], env)
const ticketOf = async (site: Site): Promise<Ticket> => {
  const result = await get(site)
  expect(result).toMatchObject({ code: 0, stderr: '' })
  return JSON.parse(result.stdout) as Ticket
}

describe('jira-cli.sh get-ticket', () => {
  it('gives the title and the description as Markdown, in one call, with a classic and a scoped token', async () => {
    const markdown = records['body of a Story'].join('\n')
    for (const env of [CLASSIC, SCOPED]) {
      expect(await get(siteWith({ description: adfOf(markdown) }), [], env)).toMatchObject({
        code: 0,
        stdout: `Title: Sample ticket\nDescription:\n${markdown}\n`,
        stderr: '',
        requests: [`GET ${ISSUE}?fields=summary,description,project&failFast=true`]
      })
    }
  })

  it.each([
    ['null', null],
    ['an empty document', doc()]
  ])('gives an empty text for a description that is %s', async (_name, description) => {
    expect((await get(siteWith({ description }), [])).stdout).toBe('Title: Sample ticket\nDescription:\n\n')
    expect(await ticketOf(siteWith({ description }))).toMatchObject({ body: '' })
  })

  it('gives with --json the object of the GitHub adapter, in either order of the arguments', async () => {
    const site = siteWith({ comments: numbered(2) })
    for (const args of [
      ['PROJ-12', '--json'],
      ['--json', 'PROJ-12']
    ]) {
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['get-ticket', ...args])
      expect(result.requests).toEqual([ALL, page(0)])
      expect(JSON.parse(result.stdout)).toEqual({
        number: 'PROJ-12',
        title: 'Sample ticket',
        body: 'What it is about.',
        state: 'OPEN',
        stateReason: null,
        url: null,
        labels: ['complexity: medium', 'ui'],
        boardStatus: 'In Progress',
        comments: [
          { body: 'comment 1', authorAssociation: 'MEMBER' },
          { body: 'comment 2', authorAssociation: 'MEMBER' }
        ],
        // No `bodyLocked`: nothing in the description would be destroyed (jira-cli.edit.spec.ts)
        revision: expect.stringMatching(/^\d+-\d+$/)
      })
    }
  })

  it('gives completed for a closed ticket, and never null for a status the workflow does not map', async () => {
    expect(await ticketOf(siteWith({ status: '10007' }))).toMatchObject({ state: 'CLOSED', stateReason: 'completed', boardStatus: 'Done' })
    const parked = await ticketOf(siteWith({ status: '10042' }))
    expect(parked).toMatchObject({ state: 'OPEN', boardStatus: 'not mapped: 10042' })
    // null means "not started" to the re-sync of a Story, which would rewrite the body somebody is building from
    const statuses = manifestOf('solo').workflow.statuses.map(({ name }) => name)
    expect(modeOf(parked.boardStatus, statuses).mode).toBe('comment-only')
    expect(modeOf((await ticketOf(siteWith({ status: '10001' }))).boardStatus, statuses).mode).toBe('rewrite')
  })

  it.each([
    [0, [0]],
    [1, [0]],
    [50, [0]],
    [51, [0, 49]],
    [120, [0, 49, 98]]
  ])('reads %i comments, the oldest first', async (count, starts) => {
    const site = siteWith({ comments: numbered(count) })
    const result = await get(site)
    expect(result).toMatchObject({ code: 0, stderr: '', requests: [ALL, ...starts.map(page)] })
    expect((JSON.parse(result.stdout) as Ticket).comments.map(({ body }) => body)).toEqual(textsOf(count))
  })

  it('skips nothing when Jira gives shorter pages than asked', async () => {
    const site = { ...siteWith({ comments: numbered(9) }), commentPageSize: 4 }
    const result = await get(site)
    expect(result.requests).toEqual([ALL, page(0), page(3), page(6)])
    expect((JSON.parse(result.stdout) as Ticket).comments.map(({ body }) => body)).toEqual(textsOf(9))
    // One at a time leaves no room for the comment that joins two pages: a failure, not a loop
    expect(await get({ ...site, commentPageSize: 1 })).toMatchObject({ code: 1, stdout: '' })
  })

  const good = (start: number, count = 120): Record<string, unknown> => ({
    startAt: start,
    maxResults: 50,
    total: count,
    comments: numbered(count).slice(start, start + 50)
  })
  const odd: [string, (start: number) => SiteAnswer | 'lost'][] = [
    ['a cut connection', () => 'lost'],
    ['a 401', () => 401],
    ['a 403', () => 403],
    ['a 404', () => 404],
    ['a 429', () => 429],
    ['a 500', () => 500],
    ['an empty body', () => ({ raw: '' })],
    ['a page of HTML', () => ({ raw: '<!DOCTYPE html>' })],
    ['a cut page', (start) => ({ raw: JSON.stringify(good(start)).slice(0, -3) })],
    ['a page given twice', (start) => ({ raw: `${JSON.stringify(good(start))}\n${JSON.stringify(good(start))}` })],
    ['no total', (start) => ({ body: { ...good(start), total: undefined } })],
    ['a total that is a text', (start) => ({ body: { ...good(start), total: '120' } })],
    ['a total below what was read', (start) => ({ body: { ...good(start), total: start + 10 } })],
    ['another start', (start) => ({ body: { ...good(start), startAt: start + 1 } })],
    ['no start', (start) => ({ body: { ...good(start), startAt: undefined } })],
    ['no comments', (start) => ({ body: { ...good(start), comments: undefined } })],
    ['an empty list while the total says more', (start) => ({ body: { ...good(start), comments: [] } })],
    ['a comment with no id', (start) => ({ body: { ...good(start), comments: [{ body: said('x') }] } })],
    ['a comment with no body', (start) => ({ body: { ...good(start), comments: [{ id: '30001' }] } })],
    ['a comment whose body is a text', (start) => ({ body: { ...good(start), comments: [{ id: '30001', body: 'x' }] } })]
  ]
  describe.each([1, 2, 3])('when page %i of the comments fails', (failing) => {
    it.each(odd)('%s: it gives nothing', async (_name, gives) => {
      const site = siteWith({ comments: numbered(120) })
      const start = (failing - 1) * 49
      site.before = (_call, _site, request) => (request === page(start) ? { gives: gives(start) } : undefined)
      const result = await get(site)
      expect(result).toMatchObject({ code: 1, stdout: '' })
      expect(new Set(result.requests).size).toBe(failing + 1)
      expect(result.stderr).toMatch(/^Error: /)
      expect(result.stderr).toContain('The comments of PROJ-12 were not all read. This is a failure, not a ticket with none.')
    })
  })

  it('says that a comment is there twice', async () => {
    const comments = numbered(60)
    comments[55] = comments[3]
    expect(await get(siteWith({ comments }))).toMatchObject({ code: 1, stdout: '' })
  })

  describe('when the comments change between two pages', () => {
    const change = async (edit: (comments: SiteComment[]) => SiteComment[], count = 60): Promise<Run> => {
      const site = siteWith({ comments: numbered(count) })
      site.before = before({ 3: ({ issues }) => (issues['PROJ-12'].comments = edit(issues['PROJ-12'].comments ?? [])) })
      return get(site)
    }

    it('gives one that was added too', async () => {
      const result = await change((all) => [...all, ...numbered(1, 60)])
      expect((JSON.parse(result.stdout) as Ticket).comments.map(({ body }) => body)).toEqual(textsOf(61))
    })

    it('asks for one more page when those that were added need it', async () => {
      const result = await change((all) => [...all, ...numbered(50, 60)])
      expect(result.requests).toEqual([ALL, page(0), page(49), page(98)])
      expect((JSON.parse(result.stdout) as Ticket).comments).toHaveLength(110)
    })

    it.each<[string, (comments: SiteComment[]) => SiteComment[]]>([
      ['one already read is deleted', (all) => all.slice(1)],
      ['the last one read is deleted', (all) => all.filter((_, index) => index !== 49)],
      // The total is then the same, and a comment would be missing without a word
      ['one is deleted and another is added', (all) => [...all.slice(1), ...numbered(1, 60)]],
      ['they are all deleted', () => []]
    ])('gives nothing when %s', async (_name, edit) => {
      expect(await change(edit)).toMatchObject({ code: 1, stdout: '' })
    })

    it('leaves out one that was deleted before its page was read', async () => {
      const result = await change((all) => all.slice(0, -1))
      expect((JSON.parse(result.stdout) as Ticket).comments).toHaveLength(59)
    })
  })

  it.each<[string, (fields: Record<string, unknown>) => unknown]>([
    ['no description', (fields) => delete fields.description],
    ['a description that is a text', (fields) => (fields.description = 'plain')],
    ['no summary', (fields) => delete fields.summary]
  ])('refuses an answer with %s', async (_name, change) => {
    const fields: Record<string, unknown> = { project: { key: 'PROJ' }, summary: 'x', description: null, labels: [], status: { id: '10003', statusCategory: { key: 'new' } } }
    change(fields)
    for (const flags of [[], ['--json']]) {
      const result = await get({ ...siteWith(), before: () => ({ gives: { body: { key: 'PROJ-12', fields } } }) }, flags)
      expect(result).toMatchObject({ code: 1, stdout: '' })
      expect(result.stderr).toContain('Jira did not give PROJ-12 whole')
    }
  })

  it.each<[string, string[], unknown, number]>([
    ['no ticket', [], manifestOf('solo'), 1],
    ['two tickets', ['PROJ-12', 'PROJ-4'], manifestOf('solo'), 1],
    ['another option', ['PROJ-12', '--yaml'], manifestOf('solo'), 1],
    ['a ticket of another project', ['OTHER-12'], manifestOf('solo'), 1],
    ['no mapping, with --json', ['PROJ-12', '--json'], { workflow: { ...manifestOf('solo').workflow, jira: undefined } }, 2]
  ])('refuses %s, and asks nothing', async (_name, args, manifest, code) => {
    expect(await runOnSite(sandbox, siteWith(), manifest, ['get-ticket', ...args], {})).toMatchObject({ code, stdout: '', requests: [] })
  })

  it('tells no account, name or site, and runs nothing it reads', async () => {
    const link = (href: string) => ({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
    const hostile = doc({
      type: 'paragraph',
      content: [
        { type: 'mention', attrs: { id: 'dummy-account-id', text: '@Dummy Person' } },
        { type: 'text', text: ' $(touch ran) `touch ran` %s %n \\n \u001b[31mred\u0007 "quoted" ' },
        link('https://placeholder-site.atlassian.net/browse/PROJ-4')
      ]
    })
    const seen = '@someone $(touch ran) `touch ran` %s %n \\n [31mred "quoted" PROJ-4'
    const site = siteWith({ description: hostile, comments: [{ id: '30001', body: hostile }] })
    expect((await get(site, [])).stdout).toBe(`Title: Sample ticket\nDescription:\n${seen}\n`)
    expect(await ticketOf(site)).toMatchObject({ body: seen, comments: [{ body: seen }] })
    expect(existsSync(path.join(sandbox.project, 'ran'))).toBe(false)
  })

  describe.each([
    ['', '5', 4],
    ['', '0', 4],
    ['--json', '5', 13],
    ['--json', '0', 13]
  ])('get-ticket %s gives no answer when a jq gives nothing, with exit %s', (flag, exit, calls) => {
    const site = (): Site => siteWith({ comments: numbered(60) })
    const flags = flag === '' ? [] : [flag]
    const whole = once(() => get(site(), flags))
    eachJqCall({
      calls,
      count: async () => (await whole()).jqCalls,
      check: async (call) => {
        const result = await get(site(), flags, { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: exit })
        expect(result.stdout).toBe(result.code === 0 ? (await whole()).stdout : '')
      }
    })
  })

  it('reads 100 comments of 30 KB in a bounded time', async () => {
    // About as long as Jira lets one be: more formatting than this would pass its limit
    const part = `**Scenario** \`run\` of é rows, see [the run](https://example.com/run/42). ${'A line of the log, as it was. '.repeat(60)}`.trimEnd()
    const markdown = Array(17).fill(part).join('\n\n')
    const body = adfOf(markdown)
    expect(markdown.length).toBeGreaterThan(30_000)
    expect(JSON.stringify(body).length).toBeLessThan(2 * LIMIT)
    const site = siteWith({ comments: numbered(100).map(({ id }) => ({ id, body })) })
    const start = Date.now()
    const ticket = await ticketOf(site)
    const took = Date.now() - start
    expect(ticket.comments).toHaveLength(100)
    expect(ticket.comments[99].body).toBe(markdown)
    expect(took).toBeLessThan(45_000)
  })
})

const post = (site: Site, text: string | Buffer, env: Record<string, string> = CLASSIC): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), ['comment', 'PROJ-12', '-'], env, text)
const DONE = '✓ Comment recorded on PROJ-12\n'
const open = (change: Partial<SiteIssue> = {}): Site => allowComments(siteWith(change))

describe('jira-cli.sh comment', () => {
  const inProject = (name: string, content: string | Buffer): string => {
    writeFileSync(path.join(sandbox.project, name), content)
    return name
  }

  it('sends a text of stdin or of a file as ADF, in two calls, with a classic and a scoped token', async () => {
    const markdown = '## Test report\n\n- **OK**, see `x`\n'
    for (const name of ['report.md', '-report.md', 'a report $(touch ran).md']) {
      const site = open()
      const file = inProject(name, markdown)
      expect(await runOnSite(sandbox, site, manifestOf('solo'), ['comment', 'PROJ-12', file], SCOPED)).toMatchObject({ code: 0, stdout: DONE, stderr: '', requests: [READ, SEND] })
      expect(commentsOf(site)).toEqual([adfOf(markdown)])
      rmSync(path.join(sandbox.project, file))
    }
    const site = open()
    expect(await post(site, markdown)).toMatchObject({ code: 0, stdout: DONE, stderr: '', requests: [READ, SEND] })
    expect(commentsOf(site)).toEqual([adfOf(markdown)])
    expect(existsSync(path.join(sandbox.project, 'ran'))).toBe(false)
  })

  // The site is a private value: runOnSite fails when a command prints it or gives it to a process as an argument
  it('gives a link to an issue the address of the site, and nothing else changes on the way back', async () => {
    const site = open()

    expect(await post(site, 'See [the export](PROJ-7), `[x](PROJ-8)`.')).toMatchObject({ code: 0, stderr: '' })

    expect(JSON.stringify(commentsOf(site)).match(/https:[^"]*/g)).toEqual([`https://${CLASSIC.ATLASSIAN_SITE}/browse/PROJ-7`])
    expect((await ticketOf(site)).comments[0].body).toBe('See [the export](PROJ-7), `[x](PROJ-8)`.')
  })

  it.each(Object.entries(records))('a %s is read back as it was written', async (_name, lines) => {
    const site = open()
    expect((await post(site, `${lines.join('\n')}\n`)).code).toBe(0)
    expect((await ticketOf(site)).comments).toEqual([{ body: lines.join('\n'), authorAssociation: 'MEMBER' }])
  })

  it.each<[string, string, string]>([
    ['CRLF', 'one\r\ntwo\r\n\r\nthree', 'one\ntwo\n\nthree'],
    ['terminal escapes', 'a \u001b[31mred\u001b[0m \u0007\u009b word', 'a [31mred[0m  word'],
    ['a mention', 'cc @jane and [~accountid:abc]', 'cc @jane and [@someone]'],
    ['a javascript: link', '[x](javascript:alert(1)) <script>x</script>', '[x](javascript:alert(1)) <script>x</script>'],
    ['a shell', '$(touch ran) `touch ran` %s "x" \\', '$(touch ran) `touch ran` %s "x" \\'],
    ['a line of a curl config', 'x\n"\nurl = "https://canary.example.com"\n-K /etc/hosts', 'x\n"\nurl = "https://canary.example.com"\n-K /etc/hosts'],
    ['no line end', 'x', 'x'],
    ['characters of four bytes on every boundary', `a${'😀é'.repeat(3000)}`, `a${'😀é'.repeat(3000)}`]
  ])('takes a text with %s', async (_name, text, read) => {
    const site = open()
    expect(await post(site, text)).toMatchObject({ code: 0, stdout: DONE, stderr: '' })
    expect((await ticketOf(site)).comments[0].body).toBe(read)
    // Nobody is told, and nothing can be clicked
    expect(JSON.stringify(commentsOf(site))).not.toMatch(/"mention"|"link"/)
    expect(existsSync(path.join(sandbox.project, 'ran'))).toBe(false)
  })

  it('never has the text in an argument', async () => {
    await post(open(), 'CANARY-TEXT')
    expect(readFileSync(path.join(sandbox.log, 'argv'), 'utf8')).not.toContain('CANARY')
  })

  describe('the size', () => {
    const lengthOf = (adf: unknown): number => JSON.stringify(adf).length
    // An emoji counts for two
    it.each(['a', 'é', '😀'])('takes a comment of %s that is exactly at the limit, and refuses one more character', async (char) => {
      const room = LIMIT - lengthOf(said(''))
      const text = 'a'.repeat(room % char.length) + char.repeat(Math.floor(room / char.length))
      expect(lengthOf(said(text))).toBe(LIMIT)
      const site = open()
      expect(await post(site, text)).toMatchObject({ code: 0, stdout: DONE, stderr: '' })
      expect(commentsOf(site)).toEqual([said(text)])

      const refused = await post(open(), `${text}a`)
      expect(refused).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(refused.stderr).toBe(
        `Error: the comment is ${lengthOf(asCode(`${text}a`))} characters long in the format of Jira, and Jira takes ${LIMIT} characters at most. Nothing was sent.\n` +
          'Shorten it, or put the detail in a page and link to it.\n'
      )
    })

    /** Bullets cost several times their text in ADF. */
    const bullets = (length: number): string => {
      const line = '- a line of the report\n'
      const body = line.repeat(Math.floor((length - lengthOf(asCode(''))) / (line.length + 1)))
      return body + 'x'.repeat(length - lengthOf(asCode(body)))
    }
    it('sends a text that is too long with its formatting as one block of code, up to the limit, and says so', async () => {
      const text = bullets(LIMIT)
      expect(lengthOf(asCode(text))).toBe(LIMIT)
      expect(lengthOf(adfOf(text))).toBeGreaterThan(LIMIT)
      const site = open()
      const result = await post(site, `${text}\n`)
      expect(result).toMatchObject({ code: 0, stdout: DONE, requests: [READ, SEND] })
      expect(result.stderr).toBe('Notice: with its formatting the comment is longer than the 32767 characters Jira takes. It is sent whole, as one block of code.\n')
      expect(commentsOf(site)).toEqual([asCode(text)])
      expect((await ticketOf(site)).comments[0].body).toBe(`\`\`\`markdown\n${text}\n\`\`\``)

      expect(await post(open(), bullets(LIMIT + 1))).toMatchObject({ code: 2, stdout: '', requests: [] })
    })

    it('keeps the formatting of a list that is exactly at the limit', async () => {
      const item = (text: string) => ({ type: 'listItem', content: [paragraph(text)] })
      const list = (texts: string[]) => doc({ type: 'bulletList', content: texts.map(item) })
      const texts = Array<string>(300).fill('a')
      texts[0] = 'a'.repeat(1 + LIMIT - lengthOf(list(texts)))
      const site = open()
      expect(await post(site, texts.map((text) => `- ${text}`).join('\n'))).toMatchObject({ code: 0, stderr: '' })
      expect(commentsOf(site)).toEqual([list(texts)])
      texts[0] += 'a'
      const over = open()
      expect((await post(over, texts.map((text) => `- ${text}`).join('\n'))).stderr).toContain('as one block of code')
      expect(commentsOf(over)).toEqual([asCode(texts.map((text) => `- ${text}`).join('\n'))])
    })

    it.each([
      ['a text of more than 1 MiB', '-', 'x'.repeat(1_048_577)],
      ['a file without end', '/dev/zero', '']
    ])('refuses %s without converting it', async (_name, file, input) => {
      const result = await runOnSite(sandbox, open(), manifestOf('solo'), ['comment', 'PROJ-12', file], CLASSIC, input)
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(result.stderr).toContain('the comment is over 1048576 bytes')
    })
  })

  describe('before anything is sent', () => {
    it.each<[string, string | Buffer, string]>([
      ['nothing', '', 'the comment is empty'],
      ['blank lines', ' \n\t\r\n\u200b\n', 'the comment is empty'],
      ['a byte order mark alone', '\ufeff', 'the comment is empty'],
      ['two of them on two lines', '\ufeff\n \ufeff\n', 'the comment is empty'],
      ['a word joiner', '\u2060\n', 'the comment is empty'],
      ['a soft hyphen', '\u00ad', 'the comment is empty'],
      ['a NUL', 'a\0b', 'not a text in UTF-8'],
      ['broken UTF-8', Buffer.from([0x61, 0xe2, 0x82, 0x62]), 'not a text in UTF-8'],
      ['Latin-1', Buffer.from('déjà vu', 'latin1'), 'not a text in UTF-8'],
      ['UTF-16', Buffer.from('\ufeffa text', 'utf16le'), 'not a text in UTF-8'],
      ['a character lost before', 'a \ufffd b', 'not a text in UTF-8']
    ])('refuses %s', async (_name, text, says) => {
      const result = await post(open(), text)
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(result.stderr).toContain(says)
      expect(result.stderr).toContain('Nothing was sent.')
    })

    it('refuses a file that is missing, unreadable, a directory or a broken link, and does not repeat its name', async () => {
      const closed = path.join(sandbox.project, 'canary-closed')
      writeFileSync(closed, 'x')
      chmodSync(closed, 0o000)
      mkdirSync(path.join(sandbox.project, 'canary-folder'))
      const cases: [string, string][] = [
        ['canary-missing', 'does not exist'],
        ['canary-folder', 'is a directory'],
        ['', 'does not exist']
      ]
      // root reads any file
      if (process.getuid?.() !== 0) cases.push(['canary-closed', 'cannot be read'])
      try {
        for (const [file, says] of cases) {
          const result = await runOnSite(sandbox, open(), manifestOf('solo'), ['comment', 'PROJ-12', file], {})
          expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
          expect(result.stderr).toBe(`Error: the file of the comment ${says}. Nothing was sent.\nGive the path of a text file you can read, or - to give the text on stdin.\n`)
        }
      } finally {
        rmSync(closed)
        rmSync(path.join(sandbox.project, 'canary-folder'), { recursive: true })
      }
    })

    it.each([[[]], [['PROJ-12']], [['PROJ-12', '-', 'more']], [['OTHER-12', '-']], [['PROJ-12/../PROJ-4', '-']]])('refuses the arguments %j', async (args) => {
      const result = await runOnSite(sandbox, open(), manifestOf('solo'), ['comment', ...args], {}, 'x')
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
    })

    it.each<[string, string | undefined, string]>([
      ['service_desk', 'service_desk', 'PROJ is a service desk project, where customers can read a comment. Nothing was sent.'],
      ['customer_service', 'customer_service', 'PROJ is a kind of project where customers might read a comment. Nothing was sent.']
    ])('refuses a project of the kind %s', async (_name, projectType, says) => {
      const result = await post({ ...open(), projectType }, 'x')
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [READ], stderr: `Error: ${says}\nWrite the comment in Jira yourself, as an internal note.\n` })
    })

    it.each(['software', 'business', 'product_discovery'])('takes a project of the kind %s', async (projectType) => {
      expect(await post({ ...open(), projectType }, 'x')).toMatchObject({ code: 0, stdout: DONE })
    })

    it('sends nothing to a ticket that moved, that answers with another number, or whose kind of project is not given', async () => {
      const elsewhere = open()
      elsewhere.moved = { 'PROJ-12': 'OTHER-3' }
      elsewhere.issues['OTHER-3'] = issue()
      const untold = { ...open(), before: () => ({ gives: { body: { key: 'PROJ-12', fields: { project: { key: 'PROJ' } } } } }) }
      for (const site of [elsewhere, { ...open(), moved: { 'PROJ-12': 'PROJ-4' } }, untold]) {
        const result = await post(site, 'x')
        expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ] })
        expect(result.stderr).toContain('PROJ-12 was not read, so the comment was not sent.')
        expect(result.stderr).not.toContain('OTHER')
      }
    })

    it.each<[SiteAnswer | 'lost']>([['lost'], [401], [403], [500]])('sends nothing when the ticket is not read: %j', async (gives) => {
      const site = open()
      site.before = before({ 1: { gives } })
      const result = await post(site, 'x')
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ] })
      expect(result.stderr).toContain('PROJ-12 was not read, so the comment was not sent.')
    })
  })

  describe('when Jira refuses the comment', () => {
    it.each<[SiteAnswer, string, string]>([
      [{ status: 400, body: { errors: { comment: 'Message localise' } } }, 'HTTP 400), fields: comment', 'shorten it'],
      [401, 'token expired', 'Stop and ask the developer for a new token.'],
      [403, 'HTTP 403', 'needs the Add comments permission'],
      [404, 'HTTP 404', 'needs the Add comments permission'],
      [413, 'HTTP 413', 'shorten it'],
      [429, 'rate limiting', 'Try again later.']
    ])('%j: it says that nothing was recorded, and why', async (gives, says, advice) => {
      const site = open()
      site.before = (_call, _site, request) => (request === SEND ? { gives } : undefined)
      const result = await post(site, 'x')
      // A 429 is sent again, since Jira did not process it: the first send, and three more
      expect(result).toMatchObject({ code: 1, stdout: '', requests: gives === 429 ? [READ, SEND, SEND, SEND, SEND] : [READ, SEND] })
      expect(result.stderr).toMatch(/^Error: the comment was not recorded on PROJ-12\.\nCause: /)
      expect(result.stderr).toContain(says)
      expect(result.stderr).toContain(advice)
      expect(result.stderr).not.toContain('not known')
      expect(commentsOf(site)).toEqual([])
    })

    it('sends it again after one 429, and records it once', async () => {
      const site = open()
      site.before = before({ 2: { gives: { status: 429, body: {}, headers: { 'Retry-After': '1' } } } })
      expect(await post(site, 'x')).toMatchObject({ code: 0, stdout: DONE, requests: [READ, SEND, SEND] })
      expect(commentsOf(site)).toHaveLength(1)
    })
  })

  describe('when it is not known whether the comment was recorded', () => {
    const UNKNOWN = 'Error: it is not known whether the comment was recorded on PROJ-12. It is not sent again.\nCause: '
    const events: [string, SiteEvent['gives']][] = [
      ['a cut connection', 'lost'],
      ['a 500', 500],
      ['a 503', 503],
      ['a 503 that says when to try again', { status: 503, body: {}, headers: { 'Retry-After': '1' } }],
      ['a 408', 408],
      ['a 409', 409],
      ['a redirect', 302],
      ['a 200', { body: { id: '30001' } }],
      ['a 201 with no id', { status: 201, body: {} }],
      ['a 204', 204],
      ['a page', { raw: '<!DOCTYPE html>' }],
      ['SIGTERM', 'SIGTERM'],
      ['SIGINT', 'SIGINT'],
      ['SIGHUP', 'SIGHUP'],
      ['SIGKILL', 'SIGKILL']
    ]
    it.each(events.flatMap(([name, gives]) => [true, false].map((applied): [string, boolean, SiteEvent['gives']] => [name, applied, gives])))(
      '%s (recorded: %s): it sends it once, and does not say more than it knows',
      async (name, applied, gives) => {
        const site = open()
        site.before = before({ 2: { applied, gives } })
        const result = await post(site, 'x')
        expect(result.code).not.toBe(0)
        expect(result).toMatchObject({ stdout: '', requests: [READ, SEND] })
        expect(commentsOf(site)).toHaveLength(applied ? 1 : 0)
        if (name === 'SIGKILL') return
        expect(result.code).toBe(1)
        expect(result.stderr.startsWith(UNKNOWN)).toBe(true)
        expect(result.stderr).toContain('Read the ticket before you run the command again: .claude/skills/sf-tool-jira/jira-cli.sh get-ticket PROJ-12 --json')
      }
    )

    it('a 429 then a cut connection is not a refusal', async () => {
      const site = open()
      site.before = before({ 2: { gives: { status: 429, body: {}, headers: { 'Retry-After': '1' } } }, 3: { applied: true, gives: 'lost' } })
      const result = await post(site, 'x')
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ, SEND, SEND] })
      expect(result.stderr.startsWith(UNKNOWN)).toBe(true)
    })
  })

  describe.each(['5', '0'])('never says more than it knows when a jq gives nothing, with exit %s', (exit) => {
    eachJqCall({
      calls: 7,
      count: async () => (await post(open(), 'x')).jqCalls,
      check: async (call) => {
        const site = open()
        const result = await post(site, 'x', { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: exit })
        if (result.code === 0) expect({ stdout: result.stdout, comments: commentsOf(site) }).toEqual({ stdout: DONE, comments: [said('x')] })
        else {
          expect(result.stdout).toBe('')
          expect(result.stderr).not.toBe('')
          // Without the words of a doubt, nothing is there
          if (!result.stderr.includes('not known whether')) expect(commentsOf(site)).toHaveLength(0)
        }
      }
    })
  })

  it('keeps the title of a report behind a byte order mark', async () => {
    const site = open()
    expect((await post(site, '\ufeff## Test report\n\nAll is well.')).code).toBe(0)
    expect(commentsOf(site)).toEqual([adfOf('## Test report\n\nAll is well.')])
    expect(JSON.stringify(commentsOf(site))).toContain('"heading"')
  })

  /** The adapter behind another command line, `$CLI` being the real one. */
  const through = (line: string): Sandbox => {
    const cli = path.join(sandbox.dir, 'through.sh')
    writeFileSync(cli, `CLI='${sandbox.cli}'\n${line}\n`)
    return { ...sandbox, cli }
  }
  const run = (line: string, site: Site, args: string[]): Promise<Run> => runOnSite(through(line), site, manifestOf('solo'), ['comment', 'PROJ-12', ...args], CLASSIC, 'x')

  it('refuses a closed stdin instead of waiting for ever, and does not need one for a file', async () => {
    const closed = await run('exec /bin/bash "$CLI" "$@" <&-', open(), ['-'])
    expect(closed).toMatchObject({ code: 2, stdout: '', requests: [] })
    expect(closed.stderr).toContain('Error: stdin is closed, so there is no text to read. Nothing was sent.\nGive the path of a text file')

    const site = open()
    const file = inProject('closed.md', 'x')
    expect(await run('exec /bin/bash "$CLI" "$@" <&-', site, [file])).toMatchObject({ code: 0, stdout: DONE })
    expect(commentsOf(site)).toEqual([said('x')])
    rmSync(path.join(sandbox.project, file))
  })

  it.each([
    ['a closed stdout', 'exec /bin/bash "$CLI" "$@" >&-'],
    ['a reader that left', '/bin/bash "$CLI" "$@" | true\nexit "${PIPESTATUS[0]}"']
  ])('is no failure once the comment is recorded, with %s', async (_name, line) => {
    const site = open()
    const result = await run(line, site, ['-'])
    expect(result).toMatchObject({ code: 0, stdout: '', requests: [READ, SEND] })
    expect(result.stderr).not.toContain('Error')
    expect(commentsOf(site)).toHaveLength(1)
    // A comment that is not recorded is still one
    expect((await run(line, { ...open(), before: before({ 2: { gives: 403 } }) }, ['-'])).code).toBe(1)
  })

  it('takes nothing of what it sends or says from the environment', async () => {
    const env = { ...CLASSIC, _body: '{"body":"canary"}', JIRA_COMMENT_LIMIT: '1', JIRA_DIE_OUTCOME: 'canary', JIRA_FACT_INCLUDE: 'canary' }
    const site = open()
    expect(await post(site, 'x', env)).toMatchObject({ code: 0, stdout: DONE })
    expect(commentsOf(site)).toEqual([said('x')])
    expect((await post(open(), '', env)).stderr).toBe('Error: the comment is empty. Nothing was sent.\n')
  })
})

describe('jira-cli.sh normal-text', () => {
  /** With no credentials and a manifest nobody can read: it needs neither. */
  const normal = (text: string | Buffer, args: string[] = ['-'], env: Record<string, string> = {}): Promise<Run> => runOnSite(sandbox, siteWith(), 'not JSON', ['normal-text', ...args], env, text)
  const TABLE = '| a | b |\n| --- | --- |\n| c | d |'
  const lengthOf = (adf: unknown): number => JSON.stringify(adf).length

  it.each<[string, string, string]>([
    ['a table', `text\n${TABLE}\n`, `text\n\n${TABLE}`],
    ['bullets and tabs somebody typed', '* one\n* two\n\n\n\nx\ty', '- one\n- two\n\nx    y'],
    ['an address twice', '[https://example.com/a](https://example.com/a)', 'https://example.com/a'],
    ['a mention and an escape', '[~accountid:abc] \u001b[31mred', '[@someone] [31mred'],
    ['a shell', '$(touch ran) `touch ran` %s \\n "x"', '$(touch ran) `touch ran` %s \\n "x"'],
    ['nothing', '', ''],
    ['blank lines', ' \n\n', '']
  ])('gives %s as Jira will give it back, with no credentials and no call', async (_name, text, read) => {
    expect(await normal(text)).toMatchObject({ code: 0, stdout: `${read}\n`, stderr: '', requests: [] })
    expect(await normal(read)).toMatchObject({ code: 0, stdout: `${read}\n` })
    expect(readFileSync(path.join(sandbox.log, 'argv'), 'utf8')).not.toMatch(/accountid|touch ran|example\.com/)
    expect(existsSync(path.join(sandbox.project, 'ran'))).toBe(false)
  })

  it('gives what get-ticket reads once the text is in Jira', async () => {
    const text = `## Report\n${TABLE}\n* **ok**, see [https://example.com/a](https://example.com/a)\n`
    const site = open()
    await post(site, text)
    expect((await normal(text)).stdout).toBe(`${(await ticketOf(site)).comments[0].body}\n`)
  })

  it('reads a file too, and needs no stdin for it', async () => {
    writeFileSync(path.join(sandbox.project, '-text.md'), '* one')
    const closed = path.join(sandbox.dir, 'closed.sh')
    writeFileSync(closed, `exec /bin/bash '${sandbox.cli}' "$@" <&-\n`)
    const run = (file: string): Promise<Run> => runOnSite({ ...sandbox, cli: closed }, siteWith(), 'not JSON', ['normal-text', file], {})
    expect(await run('-text.md')).toMatchObject({ code: 0, stdout: '- one\n', requests: [] })
    expect(await run('-')).toMatchObject({ code: 2, stdout: '', requests: [] })
    rmSync(path.join(sandbox.project, '-text.md'))
  })

  it.each(['a', '😀'])('takes a text of %s that is exactly at the limit, and refuses one more character with both numbers', async (char) => {
    const room = LIMIT - lengthOf(said(''))
    const text = 'a'.repeat(room % char.length) + char.repeat(Math.floor(room / char.length))
    expect(await normal(text)).toMatchObject({ code: 0, stdout: `${text}\n` })
    expect(await normal(`${text}a`)).toMatchObject({
      code: 2,
      stdout: '',
      requests: [],
      stderr: `Error: the text is ${LIMIT + 1} characters long in the format of Jira, and Jira takes ${LIMIT} characters at most. Nothing was sent.\nShorten it, or put the detail in a page and link to it.\n`
    })
  })

  it('refuses a text whose formatting is too long, which a comment would send as one block of code', async () => {
    const text = '- a line of the report\n'.repeat(500)
    expect(text.length).toBeLessThan(LIMIT)
    const result = await normal(text)
    expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
    expect(result.stderr).toContain(`the text is ${lengthOf(adfOf(text))} characters long in the format of Jira`)
  })

  it('takes 30,000 characters of code in a bounded time', async () => {
    const text = `\`\`\`\n${`${'let a | b '.repeat(10)}\n`.repeat(300)}end\n\`\`\``
    expect(text.length).toBeGreaterThan(30_000)
    const start = Date.now()
    expect(await normal(text)).toMatchObject({ code: 0, stdout: `${text}\n` })
    expect(Date.now() - start).toBeLessThan(20_000)
  })

  it.each<[string, string | Buffer, string]>([
    ['a NUL', 'a\0b', 'the text is not a text in UTF-8'],
    ['Latin-1', Buffer.from('déjà vu', 'latin1'), 'the text is not a text in UTF-8'],
    ['far too many characters', '- a\n'.repeat(40_000), 'the text is 160000 characters long, and Jira takes 32767'],
    ['more than 1 MiB', 'x'.repeat(1_048_577), 'the text is over 1048576 bytes']
  ])('refuses %s', async (_name, text, says) => {
    const result = await normal(text)
    expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
    expect(result.stderr).toContain(says)
  })

  it.each([[[]], [['-', 'more']], [['canary-missing']]])('refuses the arguments %j', async (args) => {
    const result = await normal('x', args)
    expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
    expect(result.stderr).not.toContain('canary')
  })

  describe.each(['5', '0'])('gives no text when jq gives nothing, with exit %s', (exit) => {
    eachJqCall({
      calls: 1,
      count: async () => (await normal('x')).jqCalls,
      check: async (call) => {
        const result = await normal('x', ['-'], { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: exit })
        expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' })
      }
    })
  })
})

it('gives no process it starts the token, a text it reads, or a name the caller exported', async () => {
  const scripts = [sandbox.cli, ...readdirSync(path.join(path.dirname(sandbox.cli), 'lib')).map((name) => path.join(path.dirname(sandbox.cli), 'lib', name))]
  // Every variable the adapter uses: all of them are exported by the caller, so each one would stay exported when it takes a value
  const names = scripts.filter((file) => file.endsWith('.sh')).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/\$\{?#?(JIRA_[A-Z_]+|_?[a-z][a-z_]*)/g)].map(([, name]) => name))
  expect(names).toEqual(expect.arrayContaining(['JIRA_COMMENTS', 'JIRA_FACT', '_jira_config', '_jira_token', 'response', 'body']))
  const env = { ...CLASSIC, ...Object.fromEntries(names.map((name) => [name, 'canary-exported'])), LOG_ENVIRONMENT: '1', https_proxy: 'http://proxy.example.com' }
  const seen = (): string => readFileSync(path.join(sandbox.log, 'environment'), 'utf8')
  const isClean = (): void => {
    expect(seen()).toContain('LOG_ENVIRONMENT=1')
    expect(seen()).toContain('https_proxy=http://proxy.example.com')
    expect(seen()).not.toMatch(/canary|dummy-token|dev@example\.com|placeholder-site/i)
  }

  const site = allowComments(siteWith({ summary: 'CANARY-TITLE', description: said('CANARY-BODY'), comments: [{ id: '30001', body: said('CANARY-COMMENT') }] }))
  expect((await get(site, ['--json'], env)).stdout).toContain('CANARY-COMMENT')
  isClean()
  expect(await post(site, 'CANARY-SENT', env)).toMatchObject({ code: 0, stdout: DONE })
  isClean()
})

it('says that the converter is missing, instead of calling every answer cut', async () => {
  const converter = path.join(path.dirname(sandbox.cli), 'lib/adf.jq')
  const text = readFileSync(converter)
  rmSync(converter)
  try {
    const result = await get(siteWith(), [])
    expect(result).toMatchObject({ code: 1, stdout: '', requests: [], stderr: 'Error: lib/adf.jq is missing next to jira-cli.sh: run sf update\n' })
  } finally {
    writeFileSync(converter, text)
  }
})

describe('detect-complexity.sh', () => {
  const line = (index: number): string => `- Row ${index} of the export, \`cell\` and **bold**`
  const lines = (count: number): string => Array.from({ length: count }, (_, index) => line(index)).join('\n')
  /** The skill of the workflow in front of an adapter that declares its commands, as the real Jira one does not yet. */
  const scoreWith = async (body: string, adapter: 'github' | 'jira'): Promise<string> => {
    const answer = adapter === 'jira' ? (await get(siteWith({ description: adfOf(body) }), [])).stdout : `Title: Sample ticket\nDescription:\n${body}\n`
    const dir = path.join(sandbox.dir, `detect-${adapter}`)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(path.join(dir, '.claude/skills/sf-tool-jira'), { recursive: true })
    execFileSync('/bin/cp', ['-R', path.join(ROOT, 'scaffolds/skills-templates/workflow'), path.join(dir, '.claude/skills/sf-workflow')])
    writeFileSync(path.join(dir, 'answer'), answer)
    writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify(manifestOf('solo')))
    const cli = path.join(dir, '.claude/skills/sf-tool-jira/jira-cli.sh')
    writeFileSync(cli, `#!/bin/bash\n${stubDeclares()}[ "$1 $2 $#" = "get-ticket PROJ-12 2" ] && exec cat answer\nexit 9\n`)
    chmodSync(cli, 0o755)
    const detect = path.join(dir, '.claude/skills/sf-workflow/scripts/detect-complexity.sh')
    return execFileSync('/bin/bash', [detect, 'PROJ-12'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
  }

  it.each([
    ['under 500 characters', 'Export the rows.\n\n- one\n- two', false],
    ['over 500 characters', `The backend and the database.\n\n${lines(14)}`, true],
    ['over 100 lines', `An oauth migration.\n\n${lines(130)}\n\nThe last line names the frontend and the api.`, true],
    ['with no text', '', false]
  ])('gives the same level for one description %s, whichever adapter reads it', async (_name, body, detailed) => {
    const github = await scoreWith(body, 'github')
    expect(await scoreWith(body, 'jira')).toBe(github)
    expect(github).toContain('Suggested Complexity')
    expect(github.includes('Detailed description')).toBe(detailed)
  })
})
