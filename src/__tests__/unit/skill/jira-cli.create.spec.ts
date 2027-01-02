import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import path from 'path'
import { promisify } from 'util'

import { execFileSync } from '../../helpers/bounded-child'
import { eachJqCall } from '../../helpers/jira-jq-sweep'
import {
  allowComments,
  allowCreations,
  allowMoves,
  buildSandbox,
  CLASSIC,
  type CreationBody,
  type Kind,
  type Manifest,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type SearchBody,
  seen,
  serveSite,
  type Site,
  type SiteAnswer,
  type SiteEvent,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-005 (#1579) — the creation of Jira tickets. The site takes one write, `POST /rest/api/3/issue`, refuses what Jira refuses, and fails the run on
// anything else (allowCreations). Its index does not know a new ticket, as the one of Jira in the first seconds. `runOnSite` checks in every run that no
// private value came out, that no title was an argument and that no file was left.
let sandbox: Sandbox
const NOTED = (): string => path.join(sandbox.project, '.git/saasfoundry/jira-created')
beforeAll(async () => {
  sandbox = await buildSandbox()
  execFileSync('git', ['init', '--quiet', sandbox.project])
})
beforeEach(() => rmSync(path.dirname(NOTED()), { recursive: true, force: true }))
afterAll(() => removeSandbox(sandbox))

const CREATE = 'POST /rest/api/3/issue'
const BACK = (key: string): string => `GET /rest/api/3/issue/${key}?fields=issuetype,parent,status,labels,project&properties=sf,sf.workflow&failFast=true`
const PARENT = (key: string): string => `GET /rest/api/3/issue/${key}?fields=issuetype,project&failFast=true`
const SEARCH = 'POST /rest/api/3/search/jql'
const FINISH = 'Then run: .claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-13 "Backlog"\n'

const TYPE = { 'sf-epic': '10010', 'sf-story': '10011', 'sf-task': '10012', 'sf-issue': '10013', subtask: '10014', other: '10042' }
const issue = (type: string, change: Partial<SiteIssue> = {}): SiteIssue => ({ summary: 'Earlier ticket', status: '10003', type, labels: [], properties: {}, ...change })
/** An Epic (PROJ-4), a story under it (PROJ-5), a sub-task (PROJ-6), a type nobody mapped (PROJ-7). The next key is PROJ-13. */
const siteWith = (kind: Kind = 'team-managed', options: Parameters<typeof allowCreations>[1] = {}): Site => {
  const site = siteOf(kind, 'solo')
  site.issues = {
    'PROJ-4': issue(TYPE['sf-epic']),
    'PROJ-5': issue(TYPE['sf-story'], { parent: 'PROJ-4', properties: { sf: { type: 'sf-story' } } }),
    'PROJ-6': issue(TYPE.subtask, { parent: 'PROJ-5', properties: { sf: { type: 'sf-task' } } }),
    'PROJ-7': issue(TYPE.other),
    'PROJ-12': issue(TYPE['sf-task'])
  }
  return allowCreations(site, options)
}
interface Options {
  manifest?: Manifest
  env?: Record<string, string>
  routed?: string
}
/** Runs a creation as workflow-cli.sh does, with the marker of its command. */
const create = (site: Site, args: string[], { manifest = manifestOf('solo'), env = {}, routed = args[0] }: Options = {}): Promise<Run> =>
  runOnSite(sandbox, site, manifest, args, { ...CLASSIC, SF_WORKFLOW_ROUTED: routed, ...env })
/** A body is inside quotes in the config of curl, escaped as JSON is. */
const bodyOf = <T>(run: Run, index: number): T => JSON.parse(JSON.parse(run.bodies[index]) as string) as T
const sent = (run: Run): CreationBody => bodyOf<CreationBody>(run, 0)
const posts = (run: Run): number => run.requests.filter((request) => request === CREATE).length
const words = (node: unknown): string => {
  const { text = '', content = [] } = node as { text?: string; content?: unknown[] }
  return text + content.map(words).join('\n')
}
const TASK = ['create-ticket', 'task', 'Sample']

describe('a ticket is created whole, in one write and one read', () => {
  it.each<[string, string[], string, object]>([
    ['a ticket', TASK, '✓ Ticket PROJ-13 created\n', { type: TYPE['sf-task'], labels: [] }],
    ['a story', ['create-ticket', 'story', 'Sample'], '✓ Ticket PROJ-13 created\n', { type: TYPE['sf-story'] }],
    ['an issue', ['create-ticket', 'issue', 'Sample'], '✓ Ticket PROJ-13 created\n', { type: TYPE['sf-issue'] }],
    ['an Epic', ['create-epic', 'Sample', 'Its body'], '✓ Epic PROJ-13 created\n', { type: TYPE['sf-epic'] }],
    [
      'a ticket with its labels',
      [...TASK, '--complexity', 'low', '--nature', 'internal', '--internal', '--json'],
      '{"ticket":"PROJ-13","url":null}\n',
      { labels: ['complexity:low', 'nature:internal', 'internal'] }
    ],
    ['a ticket marked ui', [...TASK, '--ui', '--complexity', 'low'], '✓ Ticket PROJ-13 created\n', { labels: ['ui', 'complexity:low'] }],
    ['a drafting ticket', ['create-ticket', 'story', 'Sample', '--drafting', 'new'], '✓ Ticket PROJ-13 created\n', { labels: ['srs:new'] }]
  ])('%s', async (_name, args, stdout, expected) => {
    const site = siteWith()

    const run = await create(site, args)

    expect(run).toMatchObject({ code: 0, stdout, stderr: '', requests: [CREATE, BACK('PROJ-13')] })
    expect(site.issues['PROJ-13']).toMatchObject({ summary: 'Sample', status: '10001', ...expected })
    expect(site.issues['PROJ-13'].properties).toEqual({
      sf: { type: expect.stringMatching(/^sf-/), create: expect.stringMatching(/^[0-9a-f]{32}$/) },
      'sf.workflow': { status: 'Backlog', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), by: 'workflow-cli' }
    })
  })

  // AC-1: the ticket reads as it was asked, and the first move after the creation is not told that nobody made the ticket
  it('is read with its type, and its first move has no notice', async () => {
    const site = siteWith()
    await create(site, ['create-subtask', 'PROJ-5', 'Sample', '--type', 'issue'])
    allowMoves(site, 'PROJ-13')

    expect((await runOnSite(sandbox, site, manifestOf('solo'), ['get-issue-type', 'PROJ-13'])).stdout).toBe('{"name":"sf-issue","id":"10014"}\n')
    expect(JSON.parse((await runOnSite(sandbox, site, manifestOf('solo'), ['status', 'PROJ-13', '--json'])).stdout)).toMatchObject({ status: 'Backlog', drift: null })
    const move = await create(site, ['update-status', 'PROJ-13', 'In Progress'], { env: { SF_WORKFLOW_SYNC_MOVE: '1' } })
    expect(move).toMatchObject({ code: 0, stderr: '' })
  })

  // The site is a private value: runOnSite fails when a command prints it or gives it to a process as an argument
  it('gives a link to an issue the address of the site, in the body and in the comment that says why it has no SRS page', async () => {
    const site = allowComments(siteWith(), 'PROJ-13')
    const link = { type: 'link', attrs: { href: `https://${CLASSIC.ATLASSIAN_SITE}/browse/PROJ-7` } }

    const run = await create(site, ['create-subtask', 'PROJ-4', 'Sample', 'After [the export](PROJ-7)', '--bypass-srs', 'see [it](PROJ-7)'])

    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(site.issues['PROJ-13'].description).toMatchObject({ content: [{ content: [{ text: 'After ' }, { text: 'the export', marks: [link] }] }] })
    expect(JSON.stringify(site.issues['PROJ-13'].comments)).toContain(JSON.stringify(link))
  })

  it('works with a scoped token too', async () => {
    expect(await create(siteWith(), TASK, { env: SCOPED })).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-13 created\n' })
  })

  it('never uses the same number twice', async () => {
    const numbers = [await create(siteWith(), TASK), await create(siteWith(), TASK)].map((run) => (sent(run).properties[0].value as { create: string }).create)

    expect(new Set(numbers).size).toBe(2)
  })
})

describe('the Jira type of a child is chosen by the mapped ids (AC-1, section 3.2)', () => {
  const kinds: Kind[] = ['team-managed', 'company-managed']
  it.each(
    kinds.flatMap((kind) => ['story', 'task', 'issue'].flatMap((type) => [[kind, type, 'PROJ-4', TYPE[`sf-${type}` as keyof typeof TYPE]] as const, [kind, type, 'PROJ-5', TYPE.subtask] as const]))
  )('%s: a %s under %s has the type %s', async (kind, type, parent, id) => {
    const site = siteWith(kind)

    const run = await create(site, ['create-subtask', parent, 'Sample', 'Its body', '--type', type])

    expect(run).toMatchObject({ code: 0, stdout: `✓ Subtask PROJ-13 linked to parent ${parent}\n`, stderr: '', requests: [PARENT(parent), CREATE, BACK('PROJ-13')] })
    expect(site.issues['PROJ-13']).toMatchObject({ type: id, parent, properties: { sf: { type: `sf-${type}` } } })
  })

  it('a child is a story when no type is asked, as on GitHub', async () => {
    const site = siteWith()

    expect((await create(site, ['create-subtask', 'PROJ-4', 'Sample'])).code).toBe(0)
    expect(site.issues['PROJ-13'].type).toBe(TYPE['sf-story'])
  })

  it.each(
    kinds.flatMap((kind) => [
      [kind, 'a sub-task', 'PROJ-6', 'PROJ-6 is a sub-task, and a sub-task has no children in Jira. Nothing was created.'] as const,
      [kind, 'a type nobody mapped', 'PROJ-7', 'does not map (10042). Nothing was created.\nMap it with `sf workflow use <template>`.'] as const
    ])
  )('%s: nothing is created under %s', async (kind, _name, parent, message) => {
    const run = await create(siteWith(kind), ['create-subtask', parent, 'Sample'])

    expect(run).toMatchObject({ code: 2, stdout: '', requests: [PARENT(parent)] })
    expect(run.stderr).toContain(message)
  })

  it('nor under a parent that left the project, or that is not there', async () => {
    const site = siteWith()
    site.issues['OTHER-3'] = issue('10011')
    site.moved = { 'PROJ-9': 'OTHER-3' }

    const left = await create(site, ['create-subtask', 'PROJ-9', 'Sample'])
    expect([left.code, left.stdout, posts(left)]).toEqual([2, '', 0])
    expect(left.stderr).toContain('is not in project PROJ any more')
    const absent = await create(site, ['create-subtask', 'PROJ-99', 'Sample'])
    expect([absent.code, absent.stdout, posts(absent)]).toEqual([1, '', 0])
    expect(absent.stderr).toContain('Nothing was created.')
  })
})

describe('what is refused before any call (AC-4)', () => {
  const long = 'x'.repeat(256)
  it.each<[string, string[], string]>([
    ['--milestone with no name', [...TASK, '--milestone'], '--milestone takes a value'],
    ['--milestone= with no name', ['create-subtask', 'PROJ-4', 'Sample', '--milestone='], '--milestone takes a value'],
    // The rules read these as the text of an Epic
    ['--ui on an Epic', ['create-epic', 'Sample', '--ui'], 'an Epic takes no --ui'],
    ['--milestone on an Epic', ['create-epic', 'Sample', '--milestone', 'v1.0.0'], 'create-epic takes no --milestone'],
    ['--milestone alone on an Epic', ['create-epic', 'Sample', '--milestone'], 'create-epic takes no --milestone'],
    ['--milestone= on an Epic', ['create-epic', 'Sample', '--milestone=v1 beta'], 'milestone assign <epic> <name>'],
    ['an Epic under a ticket', ['create-subtask', 'PROJ-4', 'Sample', '--type', 'epic'], 'an Epic has no parent in Jira'],
    ['a type that is none', ['create-ticket', 'bug', 'Sample'], 'not a type of ticket'],
    ['a type with no Jira type', ['create-ticket', 'spike', 'Sample'], 'maps no Jira type for this ticket. Nothing was created.\nsf-spike is not mapped.'],
    ['an empty title', ['create-ticket', 'task', ' \n '], 'the title is empty'],
    ['a title nobody sees', ['create-ticket', 'task', '\u200b\u00ad'], 'the title is empty'],
    ['a title of 256 characters', ['create-ticket', 'task', long], 'the title is 256 characters long, and Jira takes 255 at most'],
    // An emoji counts for two, as in Java
    ['a title of 128 emoji', ['create-epic', '😀'.repeat(128)], 'the title is 256 characters long'],
    ['a title of a book', ['create-epic', 'x'.repeat(100_000)], 'the title is 100000 characters long'],
    ['a label with a space', [...TASK, '--nature', 'user facing'], 'Jira takes no label with a space'],
    ['a label that leaves its quotes', [...TASK, '--nature', 'a","b'], 'none with a quote'],
    ['a parent of another project', ['create-subtask', 'OTHER-4', 'Sample'], 'not a ticket of project PROJ'],
    ['an address for a parent', ['create-subtask', '4', 'Sample'], 'not a ticket of project PROJ'],
    ['a body that is too long', ['create-epic', 'Sample', 'word '.repeat(8000)], 'and Jira takes 32767 characters at most. Nothing was sent.'],
    ['a file that is not there', [...TASK, '--body-file', 'missing.md'], 'the file of the body cannot be read']
  ])('%s', async (_name, args, message) => {
    const run = await create(siteWith(), args)

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain(message)
    expect(run.stderr).toMatch(/Nothing was (created|sent)\./)
  })

  it.each(['', 'update-status', 'create-epic'])('a creation that did not come through workflow-cli.sh (%j)', async (routed) => {
    const run = await create(siteWith(), TASK, { routed })

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain('`create-ticket` goes through workflow-cli.sh')
    expect(run.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh create-ticket')
  })

  // The guards of another type would run on it
  it('a type the workflow maps and does not declare', async () => {
    const manifest = manifestOf('solo')
    manifest.workflow.issueTypes = manifest.workflow.issueTypes.filter(({ name }) => name !== 'sf-issue')

    const run = await create(siteWith(), ['create-subtask', 'PROJ-5', 'Sample', '--type', 'issue'], { manifest })

    expect([run.code, run.stdout, posts(run)]).toEqual([2, '', 0])
    expect(run.stderr).toContain('the ticket would be read as sf-task, not as sf-issue. Nothing was created.')
  })

  it.each([['create-ticket', 'task'], ['create-ticket', 'task', 'a', 'b'], ['create-subtask', 'PROJ-4'], ['create-epic']])('the arguments %j %j %j', async (...args) => {
    const run = await create(siteWith(), args.filter(Boolean))

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', []])
    expect(run.stderr).toContain('usage:')
  })
})

describe('the title and the text', () => {
  it('a title with quotes, a command and lines is one line, and nothing of it runs', async () => {
    const site = siteWith()
    const title = '  A "quoted" \\ $(touch hacked) `touch hacked`\n\nand {title} é😀\t* '

    expect((await create(site, ['create-ticket', 'task', title])).code).toBe(0)
    expect(site.issues['PROJ-13'].summary).toBe('A "quoted" \\ $(touch hacked) `touch hacked` and {title} é😀 *')
    expect(words(site.issues['PROJ-13'].description)).toContain('$(touch hacked)')
  })

  it('takes a title of 255 characters', async () => {
    expect((await create(siteWith(), ['create-ticket', 'task', 'x'.repeat(255)])).code).toBe(0)
  })

  it('writes the text that was given, as Jira shows it', async () => {
    const site = siteWith()
    writeFileSync(path.join(sandbox.project, 'body.md'), '## Goal\n\n- **one** `$(two)`\n')

    const run = await create(site, [...TASK, '--body-file', 'body.md'])
    const drafting = await create(site, [...TASK, '--body-file', 'body.md', '--drafting', 'update'])
    rmSync(path.join(sandbox.project, 'body.md'))

    expect([run.code, drafting.code]).toEqual([0, 0])
    expect(site.issues['PROJ-13'].description).toMatchObject({ content: [{ type: 'heading' }, { type: 'bulletList' }] })
    expect(site.issues['PROJ-14'].description).toMatchObject({ content: [{ type: 'blockquote' }, { type: 'heading' }, { type: 'bulletList' }] })
  })

  it('takes a file whose name starts with a dash for a file', async () => {
    const site = siteWith()
    writeFileSync(path.join(sandbox.project, '-'), 'Of the file.\n')

    const run = await create(site, [...TASK, '--body-file', '-'])
    rmSync(path.join(sandbox.project, '-'))

    expect([run.code, words(site.issues['PROJ-13'].description)]).toEqual([0, 'Of the file.'])
  })

  // The first read is the check, the second one the text: a part of the file must not become the ticket
  it.each([1, 2])('a file whose read number %i fails midway is refused, and nothing is sent', async (failing) => {
    const [cat, count] = [path.join(sandbox.bin, 'cat'), path.join(sandbox.dir, 'cats')]
    writeFileSync(path.join(sandbox.project, 'body.md'), 'Whole text.\n')
    writeFileSync(cat, `#!/bin/bash\n[ "$1" = -- ] || [ $# -gt 0 ] || { echo x >> "${count}"; [ "$(grep -c x "${count}")" != ${failing} ] || { printf 'Whole'; exit 1; }; }\nexec /bin/cat "$@"\n`)
    chmodSync(cat, 0o755)
    try {
      const run = await create(siteWith(), [...TASK, '--body-file', 'body.md'])

      expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
      expect(run.stderr).toMatch(/Nothing was (created|sent)\./)
    } finally {
      for (const file of [cat, count, path.join(sandbox.project, 'body.md')]) rmSync(file, { force: true })
    }
  })

  // Both adapters hold these texts, and a ticket must open with the same sections on both
  it.each<[string, string[]]>([
    ...['epic', 'story', 'task', 'issue', 'spike'].map((type): [string, string[]] => ['body', [type]]),
    ...['srs:new', 'srs:update'].flatMap((label): [string, string[]][] => [
      ['drafting body', [label]],
      ['drafting note', [label]]
    ])
  ])('the default %s of %j is the one of github-projects-cli.sh', (what, [of]) => {
    const tools = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools')
    const functions = (file: string, names: string[]): string => {
      const code = readFileSync(path.join(tools, file), 'utf8')
      return names.map((name) => (new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(code) as RegExpExecArray)[0]).join('')
    }
    const title = 'A "title" \\ & $(x)'
    const print = (code: string, call: string): string => execFileSync('/bin/bash', ['-c', `${code}\n${call}`, 'x', of, title], { encoding: 'utf8' })
    const github = functions('github-projects/github-projects-cli.sh', ['render_skeleton_body', 'drafting_note', 'drafting_body'])
    const jira = functions('jira/lib/tickets.sh', ['jira_with_title', 'jira_default_body', 'jira_drafting_note', 'jira_drafting_body'])

    const calls: Record<string, [string, string]> = {
      body: ['render_skeleton_body "$1" "$2"', 'jira_default_body "$1" "$2"'],
      'drafting body': ['drafting_body "$1" "$2"', 'jira_drafting_note "$1"; jira_drafting_body "$1" "$2"'],
      'drafting note': ['drafting_note "$1"; echo', 'jira_drafting_note "$1"']
    }
    expect(print(jira, calls[what][1])).toBe(print(github, calls[what][0]))
  })
})

describe('every way a creation can end (AC-2, section 3.4)', () => {
  it.each<[number, string, string]>([
    [400, 'Jira refused the request (HTTP 400), fields: customfield_10050, summary', 'verify says what to do'],
    [401, 'token expired or lacks a scope', 'Ask the developer for a new token'],
    [403, 'permission denied', 'Create issues permission'],
    [404, 'not found', 'Create issues permission'],
    [422, 'Jira refused the request (HTTP 422)', 'verify says what to do']
  ])('Jira refuses with %i: nothing was created', async (status, message, next) => {
    const site = siteWith()
    site.answers = { [CREATE]: { status, body: { errorMessages: ['Message localise'], errors: { customfield_10050: 'Message localise', summary: 'Message localise' } } } }

    const run = await create(site, TASK)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [CREATE]])
    expect(run.stderr).toContain('Error: Nothing was created.\n')
    expect(run.stderr).toContain(message)
    expect(run.stderr).toContain(next)
    expect(existsSync(NOTED())).toBe(false)
  })

  it('a 429 is sent again, and gives up with nothing created', async () => {
    const busy = siteWith()
    busy.answers = { [CREATE]: { status: 429, body: {}, headers: { 'retry-after': '1' } } }
    const given = await create(busy, TASK)
    expect([given.code, given.stdout, given.requests]).toEqual([1, '', Array(4).fill(CREATE)])
    expect(given.stderr).toMatch(/Error: Nothing was created\.\n[\s\S]*Wait a minute\. Then run the command again\./)

    const once = siteWith()
    once.before = (call) => (call === 1 ? { gives: 429 } : undefined)
    expect(await create(once, TASK)).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-13 created\n' })
    expect(Object.keys(once.issues)).toHaveLength(6)
  })

  // 5, 6 and 7: the proxy, the site or its port was not reached. 28 is a time out, 35 and 56 a connection that broke
  it.each([5, 6, 7, 28, 35, 56])('curl ends with %i: nothing was created only when no connection was made', async (code) => {
    const curl = path.join(sandbox.bin, 'curl')
    const kept = readFileSync(curl)
    writeFileSync(curl, `#!/bin/bash\ncat >/dev/null\nexit ${code}\n`)
    try {
      const run = await create(siteWith(), TASK)

      expect([run.code, run.stdout]).toEqual([1, ''])
      expect(run.stderr).toContain(code < 8 ? 'Error: Nothing was created.\n' : 'Error: A ticket may exist')
      expect(run.stderr).toContain(`(curl exit ${code})`)
    } finally {
      writeFileSync(curl, kept)
    }
  })

  const uncertain: [string, SiteEvent['gives']][] = [
    ['the connection is cut', 'lost'],
    ['408', 408],
    ['409', 409],
    ['500', 500],
    ['503 that asks to be sent again', { status: 503, body: {}, headers: { 'retry-after': '1' } }],
    ['a 201 with no key', { status: 201, body: {} }],
    ['a page of a proxy', { raw: '<html></html>' }],
    ['a redirect', 302]
  ]
  it.each(uncertain)('%s, and the ticket is there: it is found by its number, and the creation goes on', async (_name, gives) => {
    const site = siteWith()
    // A ticket with the same title, made by somebody else a moment ago, is not it
    site.issues['PROJ-12'] = issue(TYPE['sf-task'], { summary: 'Sample', properties: { sf: { type: 'sf-task', create: 'f'.repeat(32) } } })
    let searches = 0
    site.before = (call) => (call === 1 ? { applied: true, gives } : undefined)
    site.onSearch = ({ answer }) => {
      searches += 1
      if (searches === 3) site.indexed = {}
      return searches === 2 ? 500 : answer()
    }

    const run = await create(site, TASK)

    expect(run).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-13 created\n' })
    expect(run.stderr).toMatch(/^Notice: Jira did not confirm the creation \(.*\)\. The ticket is looked for, for up to 30 seconds\.\n$/)
    expect(run.requests).toEqual([CREATE, SEARCH, SEARCH, SEARCH, BACK('PROJ-13')])
    expect(bodyOf(run, 1)).toEqual({ jql: 'project = "PROJ" AND created >= "-15m"', fields: ['project'], maxResults: 100, properties: ['sf'] })
  })

  it.each(uncertain)('%s, and the ticket is not found: it may exist, and it is not sent again', async (_name, gives) => {
    for (const applied of [false, true]) {
      const site = siteWith()
      site.before = (call) => (call === 1 ? { applied, gives } : undefined)

      const run = await create(site, TASK)

      expect([run.code, run.stdout, posts(run)]).toEqual([1, '', 1])
      expect(run.requests).toHaveLength(11)
      expect(run.stderr).toContain('Error: A ticket may exist: Jira did not say whether it created one, and it is not sent again.')
      expect(run.stderr).toContain('run: .claude/skills/sf-workflow/workflow-cli.sh list')
      expect(run.stderr).not.toContain('Nothing was created')
    }
  })

  it('a 201 with the key of another project is not taken for the ticket', async () => {
    const site = siteWith()
    site.before = (call) => (call === 1 ? { gives: { status: 201, body: { id: '70003', key: 'OTHER-3' } } } : undefined)

    const run = await create(site, TASK)

    expect([run.code, run.stdout, posts(run), existsSync(NOTED())]).toEqual([1, '', 1, false])
    expect(run.stderr).toContain('A ticket may exist')
    expect(run.stderr).toContain('HTTP 201 came back without the key of a ticket')
  })

  it('nor is one the search gives under the key of another project', async () => {
    const site = siteWith('team-managed', { late: false })
    site.before = (call) => (call === 1 ? { applied: true, gives: 'lost' } : undefined)
    site.onSearch = ({ answer }) => {
      const found = answer() as { body: { issues: { key: string }[] } }
      for (const each of found.body.issues) each.key = each.key.replace('PROJ-', 'OTHER-')
      return found
    }

    const run = await create(site, TASK)

    expect([run.code, run.stdout, existsSync(NOTED())]).toEqual([1, '', false])
    expect(run.stderr).toContain('A ticket may exist')
  })

  // Exit 2 would say that nothing was sent
  it('a new ticket that left the project at once exits 1, for a child too', async () => {
    const site = siteWith()
    site.issues['OTHER-3'] = issue(TYPE['sf-story'])
    site.before = (call) => {
      if (call === 3) site.moved = { 'PROJ-13': 'OTHER-3' }
      return undefined
    }

    const run = await create(site, ['create-subtask', 'PROJ-4', 'Sample'])

    expect([run.code, posts(run)]).toEqual([1, 1])
    expect(run.stdout).toContain('PROJ-13')
    expect(run.stderr).toContain('is not in project PROJ any more')
  })

  it('two tickets with the number are not taken for it', async () => {
    const site = siteWith('team-managed', { late: false })
    site.before = (call) => (call === 1 ? { applied: true, gives: 'lost' } : undefined)
    site.onSearch = ({ answer }) => {
      site.issues['PROJ-14'] = { ...site.issues['PROJ-13'] }
      return answer()
    }

    expect((await create(site, TASK)).stderr).toContain('A ticket may exist')
  })

  it.each<[string, (issue: SiteIssue) => void, string, string]>([
    ['the type', (made) => (made.type = TYPE['sf-story']), "its type reads as 'sf-story', not as 'sf-task'", 'Set its type right in Jira, or delete PROJ-13 there'],
    ['the type property', (made) => delete made.properties.sf, "its type reads as 'sf-task', not as 'sf-story'", 'Set its type right in Jira'],
    ['the parent', (made) => delete made.parent, 'its parent is not the one that was asked', 'Set its parent right in Jira'],
    ['the start status', (made) => (made.status = '10003'), "its status is not 'Backlog', the first one of the workflow", FINISH],
    ['a status nobody mapped', (made) => (made.status = '10042'), "its status is not 'Backlog'", FINISH],
    ['the record', (made) => delete made.properties['sf.workflow'], 'it has no record of its status', FINISH],
    ['the level', (made) => (made.labels = ['nature:internal', 'internal']), 'it lacks the label complexity:low', 'workflow-cli.sh retag PROJ-13 low'],
    ['the nature', (made) => (made.labels = ['complexity:low', 'internal']), 'it lacks the label nature:internal', 'Ask the developer to add the label nature:internal'],
    ['the marker', (made) => (made.labels = ['complexity:low', 'nature:internal', 'internal']), 'it lacks the label ui', 'workflow-cli.sh set-ui PROJ-13'],
    ['a label', (made) => (made.labels = ['complexity:low', 'nature:internal']), 'it lacks the label internal', 'Add the label internal in Jira']
  ])('the ticket exists without %s: it is named, with what finishes it', async (name, change, message, next) => {
    const site = siteWith('team-managed', { change })
    const args =
      name === 'the type property'
        ? ['create-subtask', 'PROJ-5', 'Sample']
        : name === 'the parent'
          ? ['create-subtask', 'PROJ-4', 'Sample']
          : [...TASK, '--complexity', 'low', '--nature', 'internal', '--internal', ...(name === 'the marker' ? ['--ui'] : [])]

    const run = await create(site, args)

    expect([run.code, posts(run)]).toEqual([1, 1])
    expect(run.stdout).toContain('PROJ-13')
    expect(run.stderr).toContain('Error: PROJ-13 exists, and it is not as it was asked. Do not create it again.\n')
    expect(run.stderr).toContain(message)
    expect(run.stderr).toContain(next)
    expect(run.stderr.includes(FINISH)).toBe(next === FINISH)
  })

  it.each<[string, SiteAnswer | 'lost', string]>([
    ['cut', 'lost', 'could not reach Jira'],
    ['refused', 403, 'permission denied'],
    ['broken', 500, 'HTTP 500'],
    ['of another shape', { body: {} }, 'did not give PROJ-13 whole']
  ])('the read back is %s: the ticket exists, and its key is out', async (_name, gives, cause) => {
    const site = siteWith()
    site.before = (call) => (call === 2 ? { gives } : undefined)

    const run = await create(site, [...TASK, '--json'])

    expect([run.code, run.stdout, posts(run)]).toEqual([1, '{"ticket":"PROJ-13","url":null}\n', 1])
    expect(run.stderr).toContain('Error: PROJ-13 exists, and it was not checked. Do not create it again.\n')
    expect(run.stderr).toContain(cause)
    expect(run.stderr).toContain(FINISH)
  })

  // Whatever tool breaks, and wherever: never two tickets, and never a ticket nobody is told of
  describe.each([
    ['nothing', '0'],
    ['a failure', '5']
  ])('jq gives %s at any of its calls: one write at most, and the ticket is named or said to be possible', (_name, code) => {
    eachJqCall({
      calls: 21,
      count: async () => (await create(siteWith(), ['create-subtask', 'PROJ-5', 'Sample'])).jqCalls,
      check: async (call) => {
        const site = siteWith()

        const run = await create(site, ['create-subtask', 'PROJ-5', 'Sample'], { env: { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code } })

        const made = 'PROJ-13' in site.issues
        expect(posts(run)).toBe(made ? 1 : 0)
        expect(run.stdout.includes('PROJ-13') || /A ticket may exist/.test(run.stderr)).toBe(made)
        if (run.code === 0) expect(site.issues['PROJ-13']).toMatchObject({ summary: 'Sample', type: TYPE.subtask, parent: 'PROJ-5', properties: { 'sf.workflow': { status: 'Backlog' } } })
        else if (!made) expect(run.stderr).not.toBe('')
      }
    })
  })

  // The last one is a reader that is gone: the signal it sends would end the script before the ticket is noted
  it.each(['"$0" create-ticket task Sample >&-', '"$0" create-ticket task Sample >/dev/null', '"$0" create-ticket task Sample | :'])(
    'a closed stdout does not hide the ticket: %s',
    async (command) => {
      const env = await serveSite(sandbox, siteWith())
      writeFileSync(path.join(sandbox.project, '.saasfoundry.json'), JSON.stringify(manifestOf('solo')))

      const { stderr } = await promisify(execFile)('/bin/bash', ['-c', command, sandbox.cli], { cwd: sandbox.project, env: { ...env, SF_WORKFLOW_ROUTED: 'create-ticket' } })

      expect(stderr).toContain('Notice: nobody reads stdout. ✓ Ticket PROJ-13 created')
      expect(seen(sandbox).requests).toEqual([CREATE, BACK('PROJ-13')])
    }
  )

  it('the command that finishes a ticket finishes it', async () => {
    const site = siteWith('team-managed', { change: (made) => delete made.properties['sf.workflow'] })
    await create(site, TASK)
    allowMoves(site, 'PROJ-13')

    const run = await create(site, ['update-status', 'PROJ-13', 'Backlog'])

    expect(run.code).toBe(0)
    expect(site.issues['PROJ-13'].properties['sf.workflow']).toMatchObject({ status: 'Backlog' })
  })
})

describe('a creation that is stopped', () => {
  const stopAt = (site: Site, at: number, applied: boolean, signal: NodeJS.Signals): Site => {
    site.before = (call) => {
      if (call !== at) return undefined
      sandbox.running.end?.(signal)
      return applied ? undefined : { gives: 'lost' }
    }
    return site
  }

  it.each<NodeJS.Signals>(['SIGTERM', 'SIGHUP', 'SIGINT'])('%s while Jira answers: the key is out, and what finishes the ticket', async (signal) => {
    const run = await create(stopAt(siteWith(), 1, true, signal), TASK)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '✓ Ticket PROJ-13 created\n', [CREATE]])
    expect(run.stderr).toContain('Error: PROJ-13 exists, and it was not checked. Do not create it again.\nCause: interrupted\n')
    expect(run.stderr).toContain(FINISH)
    expect(readFileSync(NOTED(), 'utf8')).toContain('20013 PROJ-13 ')
  })

  it('and the answer is lost: a ticket may exist, and nothing more is sent', async () => {
    const run = await create(stopAt(siteWith(), 1, false, 'SIGTERM'), TASK)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [CREATE]])
    expect(run.stderr).toContain('Error: A ticket may exist')
    expect(run.stderr).toContain('Cause: interrupted')
  })

  it('while the ticket is looked for: the search does not go on', async () => {
    const site = siteWith()
    site.before = (call) => (call === 1 ? { applied: true, gives: 'lost' } : undefined)
    site.onSearch = ({ answer }) => {
      sandbox.running.end?.('SIGTERM')
      return answer()
    }

    const run = await create(site, TASK)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [CREATE, SEARCH]])
    expect(run.stderr).toContain('A ticket may exist')
    expect(run.stderr).toContain('Cause: interrupted')
  })

  it('while Jira asks to wait: it is not sent again', async () => {
    const site = siteWith()
    site.before = () => {
      sandbox.running.end?.('SIGTERM')
      return { gives: { status: 429, body: {}, headers: { 'retry-after': '1' } } }
    }

    const run = await create(site, TASK)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [CREATE]])
    expect(run.stderr).toContain('Error: Nothing was created.')
  })

  it('during the read back: the ticket exists', async () => {
    const run = await create(stopAt(siteWith(), 2, true, 'SIGTERM'), TASK)

    expect([run.code, run.stdout, posts(run)]).toEqual([1, '✓ Ticket PROJ-13 created\n', 1])
    expect(run.stderr).toContain('PROJ-13 exists')
  })
})

describe('why a ticket has no SRS page', () => {
  const COMMENT = 'POST /rest/api/3/issue/PROJ-13/comment'
  it.each<[string, string[], Record<string, string>, string]>([
    ['the reason of --bypass-srs', [...TASK, '--bypass-srs', 'meta "tooling" $(x)'], {}, 'Reason: meta "tooling" $(x)'],
    ['the exempt kind', TASK, { SF_TICKET_SRS_EXEMPT: 'bug' }, 'a kind the SRS ticket gate of this project exempts']
  ])('%s is a comment on it', async (_name, args, env, text) => {
    const site = allowComments(siteWith(), 'PROJ-13')

    const run = await create(site, args, { env })

    expect(run).toMatchObject({ code: 0, stderr: '', requests: [CREATE, BACK('PROJ-13'), COMMENT] })
    expect(words(site.issues['PROJ-13'].comments?.[0].body)).toContain(text)
  })

  it('a comment that fails, or that a customer could read, is a notice', async () => {
    const site = allowComments(siteWith(), 'PROJ-13')
    site.answers = { [COMMENT]: 403 }
    const refused = await create(site, TASK, { env: { SF_TICKET_SRS_EXEMPT: 'bug' } })
    expect([refused.code, refused.stdout]).toEqual([0, '✓ Ticket PROJ-13 created\n'])
    expect(refused.stderr).toBe('Notice: Jira did not confirm the comment that says why PROJ-13 has no SRS page. If it is not on the ticket, add it by hand.\n')

    const desk = allowComments(siteWith(), 'PROJ-13')
    desk.projectType = 'service_desk'
    const read = await create(desk, TASK, { env: { SF_TICKET_SRS_EXEMPT: 'bug' } })
    expect([read.code, read.requests]).toEqual([0, [CREATE, BACK('PROJ-13')]])
    expect(read.stderr).toContain('add it by hand')
  })
})

describe('the tickets this clone created are read as they are', () => {
  const children = (site: Site, parent = 'PROJ-4'): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), ['list-incomplete-children', parent])
  const open = (run: Run): string[] => (JSON.parse(run.stdout) as { number: string }[]).map(({ number }) => number)
  const now = Math.floor(Date.now() / 1000)

  it('a child of an Epic created a moment ago is counted, though the index does not know it', async () => {
    const site = siteWith()
    expect(open(await children(site))).toEqual(['PROJ-5'])
    await create(site, ['create-subtask', 'PROJ-4', 'Sample'])

    const run = await children(site)

    expect(open(run)).toEqual(['PROJ-5', 'PROJ-13'])
    expect(bodyOf<SearchBody>(run, 0).reconcileIssues).toEqual([20013])
    // The ticket is no child of another one, and its id does no harm there
    expect(open(await children(site, 'PROJ-5'))).toEqual(['PROJ-6'])
  })

  it('holds an id, a key and a time, for this user alone', async () => {
    const site = siteWith()
    await create(site, TASK)
    await create(site, TASK)

    expect(readFileSync(NOTED(), 'utf8')).toMatch(/^20013 PROJ-13 \d{10}\n20014 PROJ-14 \d{10}\n$/)
    expect(statSync(NOTED()).mode & 0o777).toBe(0o600)
  })

  const noted = async (text: string): Promise<void> => {
    await create(siteWith(), TASK)
    writeFileSync(NOTED(), text)
  }
  /** A site with an open child of PROJ-4 its index does not know, PROJ-13, whose id is 20013. */
  const withNewChild = (): Site => {
    const site = siteWith()
    site.issues['PROJ-13'] = issue(TYPE['sf-story'], { parent: 'PROJ-4' })
    site.indexed['PROJ-13'] = null
    return site
  }
  const others = (count: number): string => Array.from({ length: count }, (_, index) => `${30001 + index} PROJ-${100 + index} ${now}\n`).join('')

  it.each<[string, string[], number[] | undefined]>([
    ['an old line', [`20005 PROJ-5 ${now - 3700}`], undefined],
    ['a line of half an hour ago, and one of a clock set back since', [`20005 PROJ-5 ${now - 1800}`, `20006 PROJ-6 ${now + 1800}`], [20005, 20006]],
    ['a line of tomorrow, and one in milliseconds', [`20006 PROJ-6 ${now + 86_400}`, `20005 PROJ-5 ${now}000`], [20006, 20005]],
    ['another project', [`20005 OTHER-5 ${now}`], undefined],
    ['an empty line', ['', `20005 PROJ-5 ${now}`, ''], [20005]],
    ['the same id twice', [`20005 PROJ-5 ${now}`, `20005 PROJ-5 ${now}`], [20005]]
  ])('%s', async (_name, held, expected) => {
    await noted(`${held.join('\n')}\n`)

    const run = await children(siteWith())

    expect(open(run)).toEqual(['PROJ-5'])
    expect(bodyOf<SearchBody>(run, 0).reconcileIssues).toEqual(expected)
    expect(run.stderr).toBe('')
  })

  it.each<[string, string]>([
    ['an id with a bracket', `1] PROJ-5 ${now}`],
    ['an id with a quote', `20005" PROJ-5 ${now}`],
    ['a command', `$(touch hacked) PROJ-5 ${now}`],
    ['a word after the time', `20005 PROJ-5 ${now} more`],
    ['a word', 'x'],
    ['a time that is cut', '20005 PROJ-5 17000'],
    ['two lines in one', `20005 PROJ-5 ${now}20006 PROJ-6 ${now}`],
    // Larger than the part that is read: no line of it is whole, or the first one is no end of a line
    ['one line over the limit', 'x'.repeat(300_000)],
    ['a long line before a good one, over the limit', `${'x'.repeat(300_000)}\n20005 PROJ-5 ${now}`]
  ])('a line that cannot be used is a failure that names the file: %s', async (_name, line) => {
    await noted(`20006 PROJ-6 ${now}\n${line}\n`)
    const started = Date.now()

    const run = await children(siteWith())

    expect([run.code, run.stdout, run.requests.includes(SEARCH)]).toEqual([1, '', false])
    expect(run.stderr).toMatch(/a line of \S*\.git\/saasfoundry\/jira-created is not "<id> <key> <time>"/)
    expect(run.stderr).toContain('Look in Jira for it, then remove that line')
    expect(run.stderr).toContain('This is a failure, not an empty list.')
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('more than 50 in the hour: every one of them is given to Jira, 50 at a time', async () => {
    await noted(`20013 PROJ-13 ${now}\n${others(119)}`)

    const run = await children(withNewChild())

    expect(open(run)).toEqual(['PROJ-5', 'PROJ-13'])
    expect([0, 1, 2].map((index) => bodyOf<SearchBody>(run, index).reconcileIssues?.length)).toEqual([50, 50, 20])
    expect(run.requests.filter((request) => request === SEARCH)).toHaveLength(4)
  })

  it('a last line with no end is ended before the next one', async () => {
    await noted(`20012 PROJ-12 ${now}`)

    await create(siteWith(), TASK)

    expect(readFileSync(NOTED(), 'utf8')).toMatch(new RegExp(`^20012 PROJ-12 ${now}\\n20013 PROJ-13 \\d{10}\\n$`))
  })

  it('is never cut, and only its end is read', async () => {
    const old = `20005 PROJ-5 ${now}\n20006 PROJ-6 ${now}\n${`30001 PROJ-100 ${now - 9000}\n`.repeat(12_000)}`
    await noted(old)

    const site = siteWith()
    await create(site, ['create-subtask', 'PROJ-4', 'Sample'])
    expect(readFileSync(NOTED(), 'utf8').startsWith(old)).toBe(true)

    const run = await children(site)
    expect(open(run)).toEqual(['PROJ-5', 'PROJ-13'])
    expect([bodyOf<SearchBody>(run, 0).reconcileIssues, run.stderr]).toEqual([[20013], ''])
  })

  it('is there and cannot be read: a failure, never an empty list', async () => {
    await create(siteWith(), TASK)
    rmSync(NOTED())
    mkdirSync(NOTED())

    const run = await children(siteWith())

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toMatch(/the list of the tickets this clone just created or put in a release cannot be read: \S*jira-created/)
    expect(run.stderr).toContain('This is a failure, not an empty list.')
  })

  // A folder stands for a file nobody may write, for root too, and /dev/null for a disk that takes the line and does not keep it
  it.each<[string, () => void]>([
    ['cannot be written', () => mkdirSync(NOTED())],
    ['does not keep what is written', () => symlinkSync('/dev/null', NOTED())]
  ])('%s: the creation says so, and what to do', async (_name, broken) => {
    mkdirSync(path.dirname(NOTED()), { recursive: true })
    broken()

    const run = await create(siteWith(), TASK)

    expect([run.code, run.stdout]).toEqual([0, '✓ Ticket PROJ-13 created\n'])
    expect(run.stderr).toContain('Notice: PROJ-13 could not be noted in the Git folder of this clone')
    expect(run.stderr).toContain('look in Jira before you close its parent')
  })

  describe('Jira refuses a search that names one of them', () => {
    const refusing = (site: Site, always = false): Site => {
      site.onSearch = ({ asked, answer }) => (always || asked?.reconcileIssues?.includes(30001) ? 400 : answer())
      return site
    }
    const ALONE = (id: number): string => `GET /rest/api/3/issue/${id}?fields=summary,status,parent&failFast=true`

    it('each one is read by itself: an open child holds its parent, a deleted one does not', async () => {
      const site = refusing(withNewChild())
      // Two that hold nothing: a finished child, and a ticket of another parent
      site.issues['PROJ-14'] = issue(TYPE['sf-story'], { parent: 'PROJ-4', status: manifestOf('solo').workflow.jira?.statuses.Done.id })
      site.indexed['PROJ-14'] = null
      await noted([20013, 20014, 20006].map((id) => `${id} PROJ-${id - 20000} ${now}\n`).join('') + others(2))

      const run = await children(site)

      expect(open(run)).toEqual(['PROJ-5', 'PROJ-13'])
      const gone = (key: string): string => `Notice: ${key}, which this clone just created or put in a release, is not found: it was deleted, or your account cannot see it. It is not counted.\n`
      expect(run.stderr).toBe(`Notice: Jira refused a search that names the tickets this clone just created or put in a release. Each one is read by itself.\n${gone('PROJ-100')}${gone('PROJ-101')}`)
      // The token is checked once, not once for each ticket that is gone
      expect(run.requests.slice(1)).toEqual([SEARCH, ALONE(20013), ALONE(20014), ALONE(20006), ALONE(30001), 'GET /rest/api/3/myself', ALONE(30002), SEARCH, SEARCH])
      expect(bodyOf<SearchBody>(run, 1)).not.toHaveProperty('reconcileIssues')
    })

    it('a 404 of a token Jira does not take any more is a failure', async () => {
      const site = refusing(withNewChild())
      site.answers = { 'GET /rest/api/3/myself': 401 }
      await noted(others(1))

      const run = await children(site)

      expect([run.code, run.stdout]).toEqual([1, ''])
    })

    describe.each([
      ['nothing', '0'],
      ['a failure', '5']
    ])('jq gives %s at any of its calls: the open child is listed, or the command fails', (_name, code) => {
      beforeEach(() => noted(`20013 PROJ-13 ${now}\n${others(1)}`))
      eachJqCall({
        calls: 19,
        count: async () => (await children(refusing(withNewChild()))).jqCalls,
        check: async (call) => {
          const run = await runOnSite(sandbox, refusing(withNewChild()), manifestOf('solo'), ['list-incomplete-children', 'PROJ-4'], {
            ...CLASSIC,
            BROKEN_JQ_CALL: String(call),
            BROKEN_JQ_EXIT: code
          })

          expect(run.code === 0 ? open(run) : run.stdout).toEqual(run.code === 0 ? ['PROJ-5', 'PROJ-13'] : '')
        }
      })
    })

    it('only the 50 it refused are read alone', async () => {
      await noted(`${others(50)}20013 PROJ-13 ${now}\n`)

      const run = await children(refusing(withNewChild()))

      expect(open(run)).toEqual(['PROJ-5', 'PROJ-13'])
      expect(run.requests.filter((request) => request.includes('fields=summary,status,parent'))).toHaveLength(50)
    })

    it.each<[string, (site: Site) => void]>([
      ['the search without them fails too', (site) => refusing(site, true)],
      ['one of them cannot be read', (site) => (site.answers = { [ALONE(20013)]: 500 })],
      ['one of them has no status', (site) => (site.answers = { [ALONE(20013)]: { body: { id: '20013', key: 'PROJ-13', fields: {} } } })]
    ])('%s: a failure, never an empty list', async (_name, broken) => {
      const site = refusing(withNewChild())
      broken(site)
      await noted(`20013 PROJ-13 ${now}\n${others(1)}`)

      const run = await children(site)

      expect([run.code, run.stdout]).toEqual([1, ''])
      expect(run.stderr).toContain('This is a failure, not an empty list.')
    })
  })

  it('no Git folder is a notice, never a failure', async () => {
    const [git, away] = [path.join(sandbox.project, '.git'), path.join(sandbox.dir, 'git-away')]
    renameSync(git, away)
    try {
      const run = await create(siteWith(), TASK)
      expect([run.code, run.stdout]).toEqual([0, '✓ Ticket PROJ-13 created\n'])
      expect(run.stderr).toContain('Notice: PROJ-13 could not be noted in the Git folder of this clone')
      expect((await children(siteWith())).code).toBe(0)
    } finally {
      renameSync(away, git)
    }
  })

  // A clone of another owner, or whose files are broken: .git is there, and Git does not open it
  it('a clone Git does not open is a failure of the list, and a notice of a creation', async () => {
    const [head, away] = [path.join(sandbox.project, '.git/HEAD'), path.join(sandbox.dir, 'head-away')]
    renameSync(head, away)
    try {
      const run = await create(siteWith(), TASK)
      expect([run.code, run.stdout]).toEqual([0, '✓ Ticket PROJ-13 created\n'])
      expect(run.stderr).toContain('Notice: PROJ-13 could not be noted in the Git folder of this clone')

      const list = await children(siteWith())
      expect([list.code, list.stdout]).toEqual([1, ''])
      expect(list.stderr).toContain('Git does not open this clone')
    } finally {
      renameSync(away, head)
    }
  })
})

describe('add-to-project: a Jira ticket is always on its board (AC-5)', () => {
  const add = (args: string[], site = siteWith()): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), ['add-to-project', ...args])
  const READ = 'GET /rest/api/3/issue/PROJ-12?fields=status,project&failFast=true'

  it.each<[string[], string]>([
    [['PROJ-12'], '✓ Ticket PROJ-12 is already in project PROJ (status kept: In Progress)\n'],
    [['PROJ-12', '--status', 'Done', '--json'], '{"ticket":"PROJ-12","action":"kept","status":"In Progress"}\n']
  ])('%j', async (args, stdout) => {
    expect(await add(args)).toMatchObject({ code: 0, stdout, stderr: '', requests: [READ] })
  })

  it('says the status the workflow does not map', async () => {
    const site = siteWith()
    site.issues['PROJ-12'].status = '10042'

    expect(JSON.parse((await add(['PROJ-12', '--json'], site)).stdout)).toEqual({ ticket: 'PROJ-12', action: 'kept', status: 'not mapped: 10042' })
  })

  it.each<[string[], number, string]>([
    [['OTHER-1'], 2, 'not a ticket of project PROJ'],
    [['PROJ-99'], 1, 'was not found'],
    [[], 1, 'usage:'],
    [['PROJ-12', '--status'], 1, '--status takes a status']
  ])('%j exits %i', async (args, code, message) => {
    const run = await add(args)

    expect([run.code, run.stdout]).toEqual([code, ''])
    expect(run.stderr).toContain(message)
  })
})
