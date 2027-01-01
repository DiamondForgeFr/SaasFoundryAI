import { writeFileSync } from 'fs'
import path from 'path'

import { plainTitle } from '../../../srs/story-body'
import { allowComments, allowEdits, buildSandbox, CLASSIC, manifestOf, removeSandbox, runOnSite, type Run, type Sandbox, SCOPED, type Site, type SiteEvent, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-005 (#1579), slice 5: `edit-ticket` on Jira. The site takes one write, `PUT /rest/api/3/issue/PROJ-12` with a title, a description or both, and fails
// the run on anything else. `runOnSite` checks in every run that no private value came out and that no title was an argument.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const READ = 'GET /rest/api/3/issue/PROJ-12?fields=summary,description,project&failFast=true'
const PUT = 'PUT /rest/api/3/issue/PROJ-12'

type Node = Record<string, unknown>
const text = (value: string, ...marks: Node[]): Node => ({ type: 'text', text: value, ...(marks.length > 0 ? { marks } : {}) })
const p = (...content: Node[]): Node => ({ type: 'paragraph', content })
const h2 = (value: string): Node => ({ type: 'heading', attrs: { level: 2 }, content: [text(value)] })
const doc = (...content: Node[]): Node => ({ version: 1, type: 'doc', content })
/** A ticket whose `Links` part holds an address its Markdown does not give back as it was. */
const LINK = p(text('PROJ-7', { type: 'link', attrs: { href: 'https://your-domain.atlassian.net/browse/PROJ-7' } }), text(' in red', { type: 'textColor', attrs: { color: '#ff5630' } }))
const HELD = doc(h2('Goal'), p(text('The old goal.')), h2('Links'), LINK)

const siteWith = (description: unknown = HELD, options: Parameters<typeof allowEdits>[2] = {}): Site => {
  const site = siteOf('team-managed', 'solo')
  site.issues = { 'PROJ-12': { summary: 'The old title', status: '10001', type: '10011', labels: [], properties: {}, description } }
  return allowEdits(site, 'PROJ-12', options)
}
const jira = (site: Site, args: string[], input: string | Buffer = '', env: Record<string, string> = CLASSIC): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), args, env, input)
const edit = (site: Site, input: string | Buffer, ...options: string[]): Promise<Run> => jira(site, ['edit-ticket', 'PROJ-12', '--body-file', '-', ...options], input)
const shown = async (site: Site): Promise<{ title: string; body: string; revision: string; bodyLocked?: string[] }> => JSON.parse((await jira(site, ['get-ticket', 'PROJ-12', '--json'])).stdout)
const puts = (run: Run): number => run.requests.filter((request) => !request.startsWith('GET ')).length
/** The site, untouched by a command that says so. */
const untouched = (site: Site, description: unknown = HELD): void => expect(site.issues['PROJ-12']).toMatchObject({ summary: 'The old title', description })

describe('a title and a description are rewritten in one write, between two reads', () => {
  it.each<[string, string[], string, string, string]>([
    ['the title', ['--title', 'A new title'], '', 'A new title', 'The old goal.'],
    ['the body', ['--body-file', '-'], '## Goal\n\nThe new goal.\n', 'The old title', 'The new goal.'],
    ['both', ['--title', 'A new title', '--body-file', '-'], '## Goal\n\nThe new goal.\n', 'A new title', 'The new goal.']
  ])('%s', async (_name, options, input, title, goal) => {
    const site = siteWith()

    const run = await jira(site, ['edit-ticket', 'PROJ-12', ...options], input)

    const what = options.length === 4 ? 'title and body' : options[0] === '--title' ? 'title' : 'body'
    expect(run).toMatchObject({ code: 0, stdout: `✓ ${what} of PROJ-12 rewritten\n`, requests: [READ, PUT, READ] })
    expect(await shown(site)).toMatchObject({ title, body: expect.stringContaining(goal) })
  })

  // `sf srs resync-story` compares a title with the one it will find: its rule is this one, or a Story reads as edited right after spawn
  it('takes a title as plainTitle of src/srs/story-body.ts says', async () => {
    const codes = [...Array(0x20).keys()]
      .slice(1)
      .concat(0x7f, 0x85, 0x9f, 0xa0, 0xad, 0x61c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2065, 0x2066, 0x2069, 0x206a, 0xfeff, 0x1f600, 0xe0067, 0xe007f)
    for (const title of [`  FR-1:\tone \n two  `, codes.map((code, index) => `${index}${String.fromCodePoint(code)}`).join('')]) {
      const site = siteWith()
      expect(await jira(site, ['edit-ticket', 'PROJ-12', '--title', title])).toMatchObject({ code: 0 })
      expect(site.issues['PROJ-12'].summary).toBe(plainTitle(title))
    }
  })

  it('works with a scoped token, and with a file', async () => {
    const site = siteWith()
    const file = path.join(sandbox.dir, 'body.md')
    writeFileSync(file, 'From a file.')

    expect(await jira(site, ['edit-ticket', 'PROJ-12', '--body-file', file], '', SCOPED)).toMatchObject({ code: 0 })
    expect((await shown(site)).body).toBe('From a file.')
  })

  // AC: what a caller did not change keeps the node Jira holds, whose link and colour the Markdown does not tell
  it('keeps the blocks that did not change as Jira holds them', async () => {
    const site = siteWith()
    const { body } = await shown(site)

    const run = await edit(site, body.replace('old goal', 'new goal'))

    expect(run).toMatchObject({ code: 0, stderr: expect.not.stringContaining('Notice') })
    expect(site.issues['PROJ-12'].description).toEqual(doc(h2('Goal'), p(text('The new goal.')), h2('Links'), LINK))
  })

  it('says which look the replaced text had, and that the history keeps it', async () => {
    const run = await edit(siteWith(), 'Nothing of it is left.')

    expect(run).toMatchObject({ code: 0, stderr: expect.stringContaining('had what the new one cannot have (textColor). The history of PROJ-12 in Jira keeps it.') })
  })

  it('never puts the text in an argument', async () => {
    await edit(siteWith(), 'canary-body-text')
    const { argv } = (await import('../../helpers/jira-site-stub')).seen(sandbox)

    expect(argv.join('\n')).not.toMatch(/canary-body-text|The old goal/)
  })

  it('writes nothing when the ticket holds it already', async () => {
    const site = siteWith()
    const { title, body } = await shown(site)

    expect(await edit(site, body, '--title', title)).toMatchObject({ code: 0, stdout: '✓ title and body of PROJ-12 already as asked: nothing to write\n', requests: [READ] })
    untouched(site)
  })
})

describe('what a person did in Jira is never overwritten', () => {
  it('is refused when the ticket changed since the revision the caller read', async () => {
    const site = siteWith()
    const { revision } = await shown(site)
    const edited = doc(h2('Goal'), p(text('A goal a person wrote.')), h2('Links'), LINK)
    site.issues['PROJ-12'].description = edited

    const run = await edit(site, 'Another text.', '--if-revision', revision)

    expect(run).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining('PROJ-12 was changed since it was read. Nothing was changed.'), requests: [READ] })
    untouched(site, edited)
  })

  it('has a revision that only the title and the description change', async () => {
    const site = allowComments(siteWith())
    const { revision } = await shown(site)
    expect(revision).toMatch(/^\d+-\d+$/)

    // An editor gives ids to the nodes, a comment and a label are not the text
    site.issues['PROJ-12'].description = JSON.parse(JSON.stringify(HELD).replace(/"type":"paragraph"/g, '"type":"paragraph","attrs":{"localId":"a1"}'))
    site.issues['PROJ-12'].labels = ['complexity:low']
    await jira(site, ['comment', 'PROJ-12', '-'], 'A comment.')
    expect((await shown(site)).revision).toBe(revision)
    expect(await edit(site, 'Another text.', '--if-revision', revision)).toMatchObject({ code: 0 })

    site.issues['PROJ-12'].description = HELD
    // The same words with another look, and another title: both are the work of a person
    site.issues['PROJ-12'].description = doc(h2('Goal'), p(text('The old goal.', { type: 'underline' })), h2('Links'), LINK)
    expect((await shown(site)).revision).not.toBe(revision)
    site.issues['PROJ-12'] = { ...site.issues['PROJ-12'], description: HELD, summary: 'The old title.' }
    expect((await shown(site)).revision).not.toBe(revision)
  })

  const image: Node = { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: 'x', collection: '' } }] }
  const locked: [string, Node][] = [
    ['media', image],
    ['mention', p({ type: 'mention', attrs: { id: 'x', text: '@Somebody' } })],
    ['panel', { type: 'panel', attrs: { panelType: 'info' }, content: [p(text('Read this.'))] }],
    ['card', p({ type: 'inlineCard', attrs: { url: 'https://example.com/a' } })],
    ['expand', { type: 'expand', attrs: { title: 'More' }, content: [p(text('More.'))] }],
    ['tasks', { type: 'taskList', attrs: { localId: 'a' }, content: [{ type: 'taskItem', attrs: { localId: 'b', state: 'TODO' }, content: [text('To do')] }] }],
    ['status', p({ type: 'status', attrs: { text: 'OK', color: 'green' } })],
    ['date', p({ type: 'date', attrs: { timestamp: '1766880000000' } })],
    ['table', { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [p(text('A cell'))] }] }] }],
    ['extension', { type: 'extension', attrs: { extensionKey: 'x', extensionType: 'y' } }],
    ['other', { type: 'aNodeOfTomorrow', content: [] }]
  ]
  it.each(locked)('is refused when the description holds: %s', async (kind, node) => {
    const description = doc(p(text('The old goal.')), node)
    const site = siteWith(description)

    const run = await edit(site, 'Another text.')

    expect((await shown(site)).bodyLocked).toEqual([kind])
    expect(run).toMatchObject({ code: 2, stdout: '', requests: [READ] })
    expect(run.stderr).toContain(`holds what this adapter cannot write again (${kind}), and a rewrite would destroy it. Nothing was changed.`)
    expect(run.stderr).toContain('comment PROJ-12 <file|->')
    untouched(site, description)
    // The title takes nothing away
    expect(await jira(site, ['edit-ticket', 'PROJ-12', '--title', 'A new title'])).toMatchObject({ code: 0 })
    expect(site.issues['PROJ-12']).toMatchObject({ summary: 'A new title', description })
  })

  // A caller that read the ticket gives its revision: that it is the last one does not unlock it
  it('is refused when the description holds an image and the revision is the one the ticket has, and when it has another', async () => {
    const site = siteWith(doc(p(text('The old goal.')), image))
    const { revision } = await shown(site)

    expect(await edit(site, 'Another text.', '--if-revision', revision)).toMatchObject({ code: 2, stderr: expect.stringContaining('cannot write again (media)'), requests: [READ] })
    expect(await edit(site, 'Another text.', '--if-revision', '1-1')).toMatchObject({ code: 2, stderr: expect.stringContaining('was changed since it was read'), requests: [READ] })
  })

  it('is refused when marks of Markdown were typed in it, which would make code of the text below', async () => {
    const description = doc(p(text('The old goal.')), p(text('```')), h2('Notes'), p(text('My own.')))
    const site = siteWith(description)
    const { body, bodyLocked } = await shown(site)

    const run = await edit(site, body.replace('old', 'new'))

    expect(bodyLocked).toEqual(['markdown'])
    expect(run).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining('would not read the same once it is written again (markdown)'), requests: [READ] })
    untouched(site, description)
  })

  it('is not touched by a text that only a tab or a space at the end tells from its own', async () => {
    const description = doc(p(text('One ')), { type: 'codeBlock', attrs: { language: 'make' }, content: [text('all:\n\tls')] })
    const site = siteWith(description)

    expect(await edit(site, 'One\n\n```make\nall:\n    ls\n```')).toMatchObject({ code: 0, stdout: expect.stringContaining('nothing to write') })
    expect(await edit(site, 'Two\n\n```make\nall:\n    ls\n```')).toMatchObject({ code: 0 })
    expect((site.issues['PROJ-12'].description as { content: Node[] }).content[1]).toEqual((description as { content: Node[] }).content[1])
  })

  it('has nothing locked in what the adapter writes itself', async () => {
    const site = siteWith()
    const all = '# One\n\nA **bold** `code` [link](https://example.com/a) 😀\n\n- a\n  - b\n\n1. c\n\n> said\n\n```sh\nls\n```\n\n---\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n'
    expect(await edit(site, all)).toMatchObject({ code: 0 })

    const read = await shown(site)

    expect(read).not.toHaveProperty('bodyLocked')
    expect(await edit(site, read.body.replace('bold', 'other'))).toMatchObject({ code: 0 })
  })
})

/** The address of an issue of the site the stub is, a private value: jira() fails when a command prints it or gives it to a process as an argument. */
const own = (key: string): string => `https://${CLASSIC.ATLASSIAN_SITE}/browse/${key}`
const to = (href: string): Node => ({ type: 'link', attrs: { href } })

describe('a link to an issue, which Jira gives back with the key alone', () => {
  // The case of the review of #1622: one word of the paragraph changes, and its links and its place were gone without a word
  it('is a link to the same issue once the words around it changed, and what is lost is said', async () => {
    const centred: Node = { ...p(text('Ask for '), text('the export', to(own('PROJ-7'))), text(' and '), text('it', to(own('PROJ-8')))), marks: [{ type: 'alignment', attrs: { align: 'center' } }] }
    const site = siteWith(doc(centred, LINK))
    const { body, revision } = await shown(site)
    expect(body).toContain('Ask for [the export](PROJ-7) and [it](PROJ-8)')

    const run = await edit(site, body.replace('Ask for', 'Wait for'), '--if-revision', revision)

    expect(run).toMatchObject({ code: 0, stderr: expect.stringContaining('had what the new one cannot have (alignment)') })
    expect(site.issues['PROJ-12'].description).toEqual(doc(p(text('Wait for '), text('the export', to(own('PROJ-7'))), text(' and '), text('it', to(own('PROJ-8')))), LINK))
    expect(await edit(site, (await shown(site)).body)).toMatchObject({ code: 0, stdout: expect.stringContaining('nothing to write') })
  })

  it('to the issue of another site leads to this one, and that is said too', async () => {
    const site = siteWith(doc(p(text('See '), text('it', to('https://your-domain.atlassian.net/browse/DEMO-7')))))

    expect(await edit(site, 'Read [it](DEMO-7)')).toMatchObject({ code: 0, stderr: expect.stringContaining('(link)') })
    expect(await edit(site, 'Read [it](DEMO-7) now')).toMatchObject({ code: 0, stderr: '' })
  })
})

describe('--check does everything but the write', () => {
  it('names on one line what the write would take away, which is still a yes', async () => {
    const site = siteWith(doc(p(text('Old', { type: 'em' }, { type: 'underline' }))))

    expect(await edit(site, 'New', '--check')).toMatchObject({ code: 0, stdout: '✓ body of PROJ-12 can be rewritten\nLoses: em, underline\n', stderr: '', requests: [READ] })
  })

  it('says yes, and what a write would refuse', async () => {
    const site = siteWith()
    const { body, revision } = await shown(site)

    expect(await edit(site, `${body}\n\nMore.`, '--check', '--if-revision', revision)).toMatchObject({ code: 0, stdout: '✓ body of PROJ-12 can be rewritten\n', requests: [READ] })
    expect(await edit(site, 'Another text.', '--check', '--if-revision', '1-1')).toMatchObject({ code: 2, requests: [READ] })
    expect(await edit(site, 'a'.repeat(40_000), '--check')).toMatchObject({ code: 2 })
    untouched(site)
  })
})

// The text alone would fit: the blocks that are kept weigh more than their Markdown, by their colours here
it('counts the length of what is sent, with the blocks that are kept', async () => {
  const lines = Array.from({ length: 200 }, (_, index) => `Line ${index}`)
  const held = doc(...lines.map((line) => p(text(line, { type: 'textColor', attrs: { color: '#ff5630' } }))))
  const site = siteWith(held)
  const longer = [...lines, 'a'.repeat(10_000)].join('\n\n')
  expect(await edit(siteWith(null), longer)).toMatchObject({ code: 0 })

  const run = await edit(site, longer)

  expect(run).toMatchObject({ code: 2, stderr: expect.stringContaining('and Jira takes 32767 characters at most'), requests: [READ] })
  untouched(site, held)
})

describe('what is refused before anything is sent', () => {
  it.each<[string, string[], string, string]>([
    ['no change', [], '', 'usage:'],
    ['an unknown option', ['--labels', 'x'], '', 'usage:'],
    ['an option with no value', ['--title'], '', 'usage:'],
    ['two tickets', ['PROJ-13', '--title', 'x'], '', 'usage:'],
    ['an empty title', ['--title', '  '], '', 'title'],
    ['a title that is too long', ['--title', 'x'.repeat(256)], '', '255'],
    ['an empty body', ['--body-file', '-'], '', 'the text of the ticket is empty'],
    ['a body nobody sees', ['--body-file', '-'], '\u200d\n', 'the text of the ticket is empty'],
    ['a body that is too long', ['--body-file', '-'], 'a'.repeat(40_000), '32767'],
    ['a revision that is none', ['--title', 'x', '--if-revision', 'latest'], '', '--if-revision takes']
  ])('%s', async (_name, options, input, says) => {
    const site = siteWith()

    const run = await jira(site, ['edit-ticket', 'PROJ-12', ...options], input)

    expect(run.code).toBe(says === 'usage:' ? 1 : 2)
    expect(run).toMatchObject({ stdout: '', stderr: expect.stringContaining(says), requests: [] })
    expect(run.stderr).not.toContain('created')
    untouched(site)
  })

  it.each(['OTHER-12', 'PROJ-12/../PROJ-4', '12', 'PROJ-012'])('a ticket that is not one of the project: %s', async (ticket) => {
    expect(await jira(siteWith(), ['edit-ticket', ticket, '--title', 'x'])).toMatchObject({ code: 2, requests: [] })
  })

  it('a ticket that moved to another project', async () => {
    const site = siteWith()
    site.moved = { 'PROJ-12': 'OTHER-3' }
    site.issues['OTHER-3'] = { ...site.issues['PROJ-12'], project: 'OTHER' }

    const run = await jira(site, ['edit-ticket', 'PROJ-12', '--title', 'x'])

    expect(puts(run)).toBe(0)
    expect(run.code).not.toBe(0)
  })

  it.each<SiteEvent['gives']>([401, 403, 404, 500, 'lost', { raw: '' }, { raw: '{"key":"PROJ-12"' }])('a ticket that is not read: %j', async (gives) => {
    const site = siteWith()
    site.before = (_call, _site, request) => (request.startsWith('GET ') ? { gives } : undefined)

    const run = await edit(site, 'Another text.')

    expect(run.code).not.toBe(0)
    expect(puts(run)).toBe(0)
    expect(run.stderr).toContain('Nothing was changed.')
    untouched(site)
  })
})

describe('when Jira does not say that it was done', () => {
  const onPut =
    (event: SiteEvent) =>
    (_call: number, _site: Site, request: string): SiteEvent | void =>
      request === PUT ? event : undefined

  it.each<[number, string]>([
    [400, 'was not rewritten'],
    [401, 'was not rewritten'],
    [403, 'Edit issues permission'],
    [404, 'was not rewritten'],
    [429, 'was not rewritten']
  ])('a refusal is said once, and sent once: %i', async (status, says) => {
    const site = siteWith()
    site.before = onPut({ gives: { status, body: {}, headers: { 'retry-after': '1' } } })

    const run = await edit(site, 'Another text.')

    expect(run).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining(says) })
    expect(puts(run)).toBe(1)
    untouched(site)
  })

  // No permission changes it, and the same text would be refused again
  it.each<[number, string]>([
    [400, 'Jira does not take this body as it is'],
    [413, 'Shorten the text']
  ])('a text Jira does not take is not a matter of permission, nor of trying again: %i', async (status, says) => {
    const site = siteWith()
    site.before = onPut({ gives: { status, body: {} } })

    const { stderr } = await edit(site, 'Another text.')

    expect(stderr).toContain('the body of PROJ-12 was not rewritten')
    expect(stderr).toContain(`HTTP ${status}`)
    expect(stderr).toContain(says)
    expect(stderr).not.toMatch(/permission|run the command again|scope/i)
  })

  // The PUT is sent once whatever the answer. The read that follows it is an ordinary one
  it('waits when the read after the write gets a 429, and reads again', async () => {
    const site = siteWith(doc(p(text('The old goal.'))))
    let limited = false
    site.before = (call, _site, request) => {
      if (call === 1 || !request.startsWith('GET ') || limited) return undefined
      limited = true
      return { gives: { status: 429, body: {}, headers: { 'retry-after': '1' } } }
    }

    expect(await edit(site, 'Another text.')).toMatchObject({ code: 0, stdout: '✓ body of PROJ-12 rewritten\n', stderr: '', requests: [READ, PUT, READ, READ] })
    expect(limited).toBe(true)
  })

  const unknown: SiteEvent['gives'][] = ['lost', 408, 409, 500, 502, { status: 503, body: {}, headers: { 'retry-after': '1' } }, 504]
  it.each(unknown)('the ticket is read, and holds the new text: %j', async (gives) => {
    const site = siteWith()
    site.before = onPut({ applied: true, gives })

    const run = await edit(site, 'Another text.')

    expect(run).toMatchObject({ code: 0, stdout: '✓ body of PROJ-12 rewritten\n', stderr: expect.stringContaining('Notice: Jira did not confirm the change') })
    expect(run.requests).toEqual([READ, PUT, READ])
  })

  it.each(unknown)('the ticket is read, and still holds the old one, which proves nothing: %j', async (gives) => {
    const site = siteWith()
    site.before = onPut({ gives })

    const run = await edit(site, 'Another text.')

    expect(run).toMatchObject({ code: 1, stdout: '' })
    expect(run.stderr).toContain('it is not known whether the body of PROJ-12 was rewritten')
    expect(run.stderr).toContain('Jira may still apply the change')
    expect(run.stderr).not.toMatch(/nothing was (changed|written)/i)
    expect(puts(run)).toBe(1)
  })

  it('says of a 503 that the change was not sent again, not that it gave up', async () => {
    const site = siteWith()
    site.before = onPut({ gives: { status: 503, body: {}, headers: { 'retry-after': '1' } } })

    expect((await edit(site, 'Another text.')).stderr).toContain('the PUT was not sent again, since it may have been applied')
  })

  it('the ticket cannot be read after a lost answer', async () => {
    const site = siteWith()
    site.before = (call, _site, request) => (request === PUT ? { applied: true, gives: 'lost' } : call > 1 ? { gives: 500 } : undefined)

    const run = await edit(site, 'Another text.')

    expect(run).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('it is not known whether the body of PROJ-12 was rewritten') })
    expect(run.stderr).not.toMatch(/nothing was (changed|written)/i)
  })

  it('somebody saved another text at the same moment', async () => {
    const site = siteWith(HELD, { change: (issue) => (issue.description = doc(p(text('A person was faster.')))) })

    const run = await edit(site, 'Another text.')

    expect(run).toMatchObject({ code: 1, stdout: '' })
    expect(run.stderr).toContain('PROJ-12 was sent its new body, and holds something else now')
    expect(run.stderr).toContain('The history of the ticket in Jira tells every change')
  })

  it.each<NodeJS.Signals>(['SIGTERM', 'SIGHUP', 'SIGINT'])('it is stopped while it waits: %s', async (signal) => {
    const site = siteWith()
    site.before = onPut({ applied: true, gives: signal })

    const run = await edit(site, 'Another text.')

    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain('it is not known whether the body of PROJ-12 was rewritten')
  })
})
