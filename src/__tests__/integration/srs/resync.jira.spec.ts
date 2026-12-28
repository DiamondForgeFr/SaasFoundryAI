import { execFile } from 'child_process'
import { cpSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

import { type RawContent } from '../../../builders/srs/types'
import { type ResyncResult } from '../../../srs/story-resync'
import { execFileSync } from '../../helpers/bounded-child'
import {
  allowComments,
  allowCreations,
  allowEdits,
  allowMoves,
  buildSandbox,
  CLASSIC,
  expectNoPrivate,
  manifestOf,
  removeSandbox,
  type Sandbox,
  seen,
  serveSite,
  type Site,
  type SiteEvent,
  siteOf,
  wordsOf
} from '../../helpers/jira-site-stub'
import { FILE_BACKEND, type FilePage } from '../../helpers/spawn-from-file'

/**
 * `sf srs resync-story` on Jira (#1579, slice 5): the Story is spawned by the real command, then the FR changes. As in spawn.jira.spec.ts, only the SRS, a
 * file, and Jira, the stub site, are replaced.
 */
jest.setTimeout(300_000)

const ROOT = path.resolve(__dirname, '../../../..')
const ENTRY = path.join(ROOT, 'src/__tests__/helpers/spawn-from-file.ts')
const TSX = pathToFileURL(require.resolve('tsx')).href
const PUT = 'PUT /rest/api/3/issue/PROJ-2'
const COMMENT = 'POST /rest/api/3/issue/PROJ-2/comment'

let s: Sandbox
let site: Site
let pages: Record<string, FilePage>
beforeAll(async () => {
  s = await buildSandbox()
  cpSync(path.join(ROOT, 'scaffolds/skills-templates/workflow'), path.join(s.project, '.claude/skills/sf-workflow'), { recursive: true })
  execFileSync('git', ['init', '--quiet', s.project])
})
afterAll(() => removeSandbox(s))

const id = (letter: string): string => letter.repeat(32)
const setCell = (field: string, value: string): void => void (pages[id('1')].blocks[0].rows!.find(([name]) => name === field)![1] = value)

interface Run {
  code: number
  stdout: string
  text: string
  /** The writes Jira was asked for. */
  writes: string[]
}
async function run(...options: string[]): Promise<Run> {
  const file = path.join(s.dir, 'srs.json')
  writeFileSync(file, JSON.stringify(pages))
  writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify({ ...manifestOf('solo'), tools: { srs: { backend: FILE_BACKEND, rootPage: { id: id('0') } } } }))
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ATLASSIAN|JIRA|SF|GITHUB|GH|GIT)_|_proxy$/i.test(name)))
  const env = { ...clean, ...(await serveSite(s, site)), NO_COLOR: '1' }
  const ended = await new Promise<Omit<Run, 'writes'>>((resolve) => {
    execFile(process.execPath, ['--import', TSX, ENTRY, file, ...options], { cwd: s.project, env, timeout: 120_000, encoding: 'utf8' }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? -1) : 0, stdout, text: stdout + stderr })
    )
  })
  expectNoPrivate(ended.text)
  return { ...ended, writes: seen(s).requests.filter((request) => !request.startsWith('GET ') && !request.endsWith('/search/jql')) }
}
const resync = (...options: string[]): Promise<Run> => run('resync-story', '--fr', 'FR-PROJ-001', ...options)
const storyOf = (ended: Run): ResyncResult['stories'][number] => (JSON.parse(ended.stdout) as ResyncResult).stories[0]
const outcomes = (ended: Run): Record<string, string> =>
  Object.fromEntries(
    storyOf(ended)
      .sections.filter(({ outcome }) => outcome !== 'unchanged')
      .map(({ heading, outcome }) => [heading, outcome])
  )

type Node = { type: string; content?: Node[]; text?: string; attrs?: Record<string, unknown>; marks?: unknown[] }
const story = () => site.issues['PROJ-2']
/** The comments of a re-sync: spawn leaves one of its own. */
const syncComments = (): unknown[] => (story().comments ?? []).filter(({ body }) => wordsOf(body).includes('sf-srs-story-sync'))
const blocks = (): Node[] => (story().description as Node).content!
/** The blocks of one section, its heading left out. */
const section = (heading: string): Node[] => {
  const all = blocks()
  const start = all.findIndex((node) => node.type === 'heading' && wordsOf(node) === heading) + 1
  expect(start).toBeGreaterThan(0)
  const end = all.findIndex((node, index) => index >= start && node.type === 'heading')
  return all.slice(start, end === -1 ? undefined : end)
}
const headings = (): string[] =>
  blocks()
    .filter(({ type }) => type === 'heading')
    .map(wordsOf)
/** A person changes the first text of a section in the editor of Jira, which gives an id to every node. */
const retype = (heading: string, text: string): void => {
  const first = (node: Node): Node => (node.text !== undefined ? node : first(node.content![0]))
  first(section(heading)[0]).text = text
  for (const [index, node] of blocks().entries()) node.attrs = { ...node.attrs, localId: `id-${index}` }
}

beforeEach(async () => {
  rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true })
  site = allowCreations(siteOf('team-managed', 'solo'))
  for (const key of ['PROJ-1', 'PROJ-2']) allowEdits(allowComments(allowMoves(site, key), key), key, { also: ['mediaSingle', 'media'] })
  const row = (field: string, value: string): string[] => [field, value]
  pages = {
    [id('a')]: { title: 'Projects', children: [id('b')], blocks: [] },
    [id('b')]: { title: 'v1 — First', children: [id('1')], blocks: [{ kind: 'paragraph', text: 'Know what is built.' }] as RawContent['blocks'] },
    [id('1')]: {
      title: 'FR-PROJ-001 — Create a project',
      children: [],
      blocks: [
        {
          kind: 'table',
          text: '',
          rows: [
            row('Field', 'Value'),
            row('Description', 'Creates it, see [the guide](https://example.com/guide_a).\n\n* once\n* or twice'),
            row('Priority', 'P1'),
            row('Complexity', 'low'),
            row('Acceptance Criteria', '• Names a project\n• Says *why*'),
            row('Validation Rules', '• 80 characters | at most')
          ]
        }
      ]
    },
    // The root of the tree resync-story walks. Last: spawn takes the first page as the feature
    [id('0')]: { title: 'SRS', children: [id('a')], blocks: [] }
  }
  const spawned = await run('--epic', 'projects', '--version', 'v1 — First')
  expect(spawned.text).toContain('created 1, reused 0')
  site.indexed = {}
})

describe('a Story that nothing changed', () => {
  it('has nothing to change, though Jira does not give back the text it was sent', async () => {
    for (const option of [['--dry-run'], []]) {
      const same = await resync(...option)

      expect([same.code, same.writes, outcomes(same)]).toEqual([0, [], {}])
      expect(same.text).toContain('already what the FR page says; comment none')
    }
  })

  it('nor once somebody opened and saved it in the editor of Jira, which gives ids to its nodes', async () => {
    for (const [index, node] of blocks().entries()) node.attrs = { ...node.attrs, localId: `id-${index}` }

    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })
})

describe('a sentence of the FR changed', () => {
  it('rewrites that section and nothing else, after one comment, and has nothing left to do', async () => {
    const before = structuredClone(blocks())
    setCell('Description', 'Creates it for a team, see [the guide](https://example.com/guide_a).\n\n* once\n* or twice')

    const dry = await resync('--dry-run')
    expect([dry.code, dry.writes, outcomes(dry)]).toEqual([0, [], { Objective: 'would-rewrite' }])
    expect(blocks()).toEqual(before)

    const done = await resync()

    expect([done.code, done.writes]).toEqual([0, [COMMENT, PUT]])
    expect(wordsOf(section('Objective'))).toBe('')
    expect(section('Objective').map(wordsOf).join(' ')).toContain('Creates it for a team, see')
    // Every other block is the one Jira held, node for node: the links of the Specifications too
    const changed = blocks().filter((node) => !before.some((held) => JSON.stringify(held) === JSON.stringify(node)))
    expect(changed.map(wordsOf).map((words) => words.slice(0, 22))).toEqual(['Creates it for a team,', expect.stringContaining('sf-srs')])
    expect(JSON.stringify(section('Specifications'))).toContain('"href":"https://www.notion.so/')
    expect(syncComments()).toHaveLength(1)

    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })

  it('changes a title, a table and the complexity too', async () => {
    pages[id('1')].title = 'FR-PROJ-001 — Start a project'
    setCell('Acceptance Criteria', '• Names a project\n• Says *why*\n• Names an owner')
    setCell('Complexity', 'medium')

    const done = await resync()

    expect([done.code, done.writes]).toEqual([0, [COMMENT, PUT, 'PUT /rest/api/3/issue/PROJ-2?returnIssue=true']])
    expect(story()).toMatchObject({ summary: 'FR-PROJ-001: Start a project', labels: ['complexity:medium'] })
    expect(section('Acceptance Criteria').map(wordsOf).join(' ')).toContain('Names an owner')
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })
})

describe('what a person wrote in Jira', () => {
  it('is held, beside a section that is rewritten, and a section of their own stays', async () => {
    retype('Constraints', 'A person wrote this.')
    blocks().splice(-1, 0, { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Notes' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'My own notes.' }] })
    setCell('Description', 'Creates it for a team.')
    setCell('Validation Rules', '• 90 characters')
    const kept = structuredClone(section('Constraints'))
    const order = headings()

    const done = await resync()

    expect([done.code, done.writes, outcomes(done)]).toEqual([0, [COMMENT, PUT], { Objective: 'rewritten', Constraints: 'held' }])
    expect(section('Constraints')).toEqual(kept)
    expect(section('Notes').map(wordsOf)[0]).toBe('My own notes.')
    expect(headings()).toEqual(order)
    const said = JSON.stringify(story().comments)
    expect(said).toContain('A person wrote this.')
    expect(said).toContain('90 characters')
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })

  it('an image in the description: a comment with the reason, once, and no write', async () => {
    blocks().splice(1, 0, { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: 'x', collection: '' } }] })
    const held = structuredClone(blocks())
    setCell('Description', 'Creates it for a team.')
    setCell('Complexity', 'medium')

    const done = await resync()

    expect([done.code, done.writes, storyOf(done).mode]).toEqual([0, [COMMENT], 'comment-only'])
    expect(JSON.stringify(story().comments)).toContain('its description holds what a rewrite would destroy (media)')
    expect([blocks(), story().labels]).toEqual([held, ['complexity:low']])
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })

  it.each<[string, (request: string) => boolean]>([
    // The plan is made on the first read of the ticket, and each write is after another one
    ['after the plan', (request) => request.includes('PROJ-2/comment?')],
    ['after the comment, before the write', (request) => request === COMMENT]
  ])('written while the command runs is never replaced: %s', async (_name, when) => {
    setCell('Description', 'Creates it for a team.')
    let done = false
    site.before = (_call, _site, request) => {
      if (done || !when(request)) return
      done = true
      retype('Constraints', 'A person wrote this just now.')
    }

    const cut = await resync()

    expect(done).toBe(true)
    expect(cut.code).not.toBe(0)
    expect(cut.writes).not.toContain(PUT)
    expect(section('Constraints').map(wordsOf).join(' ')).toContain('A person wrote this just now.')
    site.before = undefined

    // The same command then makes the change around it, and says nothing twice
    const next = await resync()
    expect([next.code, next.writes.filter((write) => write === PUT)]).toEqual([0, [PUT]])
    expect(section('Constraints').map(wordsOf).join(' ')).toContain('A person wrote this just now.')
    expect(section('Objective').map(wordsOf)).toEqual(['Creates it for a team.'])
  })
})

describe('a write that Jira does not confirm', () => {
  const onPut = (event: SiteEvent): void => void (site.before = (_call, _site, request) => (request === PUT ? event : undefined))

  it('is read back when its answer is lost: done is done', async () => {
    setCell('Description', 'Creates it for a team.')
    onPut({ applied: true, gives: 'lost' })

    const done = await resync()

    expect([done.code, storyOf(done).body.status]).toEqual([0, 'written'])
    expect(done.text).toContain('Notice: Jira did not confirm the change')
  })

  it('and not known is not "nothing": the run stops, says so, and the same command ends it with one comment', async () => {
    setCell('Description', 'Creates it for a team.')
    onPut({ gives: 'lost' })

    const cut = await resync()

    expect(cut.code).toBe(6)
    expect(cut.text).toContain('it is not known whether the body of PROJ-2 was rewritten')
    expect(cut.text).not.toMatch(/nothing was (written|changed)/i)
    site.before = undefined
    expect(await resync()).toMatchObject({ code: 0, writes: [PUT] })
    expect(syncComments()).toHaveLength(1)
  })
})

it('a text Jira cannot hold stops the run before a comment, with both numbers', async () => {
  setCell('Description', 'long '.repeat(9000))

  for (const option of [['--dry-run'], []]) {
    const refused = await resync(...option)

    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('32767')
  }
})

it('a Story in progress is told once, and is not rewritten', async () => {
  story().status = '10003'
  const held = structuredClone(blocks())
  setCell('Description', `Creates it for a team. ${'More words. '.repeat(900)}`)

  expect(await resync()).toMatchObject({ code: 0, writes: [COMMENT] })
  expect(await resync()).toMatchObject({ code: 0, writes: [] })
  expect(blocks()).toEqual(held)
})

describe('what somebody typed in Jira and a rewrite cannot say (review of #1622)', () => {
  const t = (text: string, ...marks: unknown[]): Node => ({ type: 'text', text, ...(marks.length > 0 ? { marks } : {}) })
  const p = (...content: Node[]): Node => ({ type: 'paragraph', content })
  const list = (text: string): Node => ({ type: 'bulletList', content: [{ type: 'listItem', content: [p(t(text))] }] })
  const toIssue = { type: 'link', attrs: { href: `https://${CLASSIC.ATLASSIAN_SITE}/browse/PROJ-7` } }
  /** The paragraph of the marker, the last one of the description. */
  const marker = (): Node => blocks()[blocks().length - 1]
  /** The run makes one comment and no other write, says why, and says it once. */
  const toldOnce = async (why: string): Promise<void> => {
    const before = structuredClone(blocks())
    setCell('Description', 'Creates it for a team.')

    const done = await resync()

    expect([done.code, done.writes, storyOf(done).mode]).toEqual([0, [COMMENT], 'comment-only'])
    expect(JSON.stringify(syncComments())).toContain('its body is not rewritten')
    expect(JSON.stringify(syncComments())).toContain(why)
    expect(JSON.stringify(syncComments())).not.toContain('your own')
    expect(blocks()).toEqual(before)
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  }

  it.each<[string, () => void]>([
    ['on the line of the marker', () => void marker().content!.push(t('Wait for '), t('the export', toIssue))],
    ['before the marker, on its line', () => void marker().content!.unshift(t('Wait for '), t('the export', toIssue), t(' '))],
    ['in the paragraph of the marker', () => void marker().content!.push({ type: 'hardBreak' }, t('Wait for '), t('the export', toIssue))],
    ['in one below it', () => void blocks().push(p(t('Wait for '), t('the export', toIssue)), p(t('Then go on.')))]
  ])('words and a link to an issue, %s, are kept with the link, and told once', async (_name, type) => {
    type()
    setCell('Description', 'Creates it for a team.')

    const done = await resync()

    expect([done.code, done.writes, outcomes(done).Objective]).toEqual([0, [COMMENT, PUT], 'rewritten'])
    expect(JSON.stringify(blocks())).toContain(JSON.stringify([t('Wait for '), t('the export', toIssue)]).slice(1, -1))
    expect(JSON.stringify(syncComments())).toContain('The text of Dependencies and of every section of your own was kept.')
    // The marker is the last line again, and the text above it has the hash the comment tells
    expect(wordsOf(marker())).toContain('sf-srs-story:')
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
    expect(syncComments()).toHaveLength(1)
  })

  it('says once where the words typed below the marker went, and leaves that section as it is from then on', async () => {
    blocks().push(p(t('Then go on.')))
    setCell('Description', 'Creates it for a team.')
    await resync()
    expect(JSON.stringify(syncComments())).toContain('What was typed beside or below the sync marker is now the end of \\"Design References\\", and every later re-sync leaves that section as it is.')

    setCell('Description', 'Creates it for two teams.')
    const next = await resync()

    expect([next.code, next.writes, outcomes(next)['Design References']]).toEqual([0, [COMMENT, PUT], 'held'])
    expect(JSON.stringify(syncComments()[1])).not.toContain('typed below')
    expect(blocks().filter((block) => wordsOf(block).includes('Then go on.'))).toHaveLength(1)
  })

  // The closing line of such a block was taken for an opening one: the sections below read as missing, and a rewrite left two markers
  it('a block of code in a list of their own section hides none of the sections, and the marker stays alone', async () => {
    const code = { type: 'codeBlock', attrs: { language: 'bash' }, content: [t('## not a section')] }
    const typed = [
      { type: 'heading', attrs: { level: 2 }, content: [t('Notes')] },
      {
        type: 'orderedList',
        attrs: { order: 1 },
        content: [
          { type: 'listItem', content: [code] },
          { type: 'listItem', content: [p(t('Go on.'))] }
        ]
      }
    ]
    blocks().splice(0, 0, ...typed)
    setCell('Description', 'Creates it for a team.')

    const done = await resync()

    expect([done.code, done.writes, outcomes(done)]).toEqual([0, [COMMENT, PUT], { Objective: 'rewritten' }])
    expect(blocks().slice(0, 2)).toEqual(typed)
    expect(blocks().filter((block) => wordsOf(block).includes('sf-srs-story:'))).toHaveLength(1)
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })

  it('italics in the paragraph of the marker: only a comment', async () => {
    marker().content!.push({ type: 'hardBreak' }, t('Wait for it', { type: 'em' }))

    await toldOnce('a rewrite would take away what somebody gave its text in the ticket tool, and Markdown cannot say (em)')
  })

  it('a section the SRS would rewrite, centred: only a comment', async () => {
    Object.assign(section('Objective')[0], { marks: [{ type: 'alignment', attrs: { align: 'center' } }] })

    await toldOnce('Markdown cannot say (alignment)')
  })

  it.each<[string, Node[]]>([
    ['a line of three backticks', [p(t('```')), p(t('Below it.'))]],
    ['paragraphs numbered by hand', [p(t('1. first')), p(t('2. second'))]],
    ['two lists that follow each other', [list('one'), list('two')]]
  ])('%s in a section of their own: only a comment', async (_name, typed) => {
    blocks().splice(-1, 0, { type: 'heading', attrs: { level: 2 }, content: [t('Notes')] }, ...typed)

    await toldOnce('and two lists that follow each other would become one')
  })
})

describe('an FR that is not written as Jira gives it back', () => {
  const respawn = async (): Promise<Run> => {
    rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true })
    site = allowCreations(siteOf('team-managed', 'solo'))
    for (const key of ['PROJ-1', 'PROJ-2']) allowEdits(allowComments(allowMoves(site, key), key), key)
    const spawned = await run('--epic', 'projects', '--version', 'v1 — First')
    site.indexed = {}
    return spawned
  }

  it('a title with a tab, a character nobody sees and a line end is not one somebody edited', async () => {
    pages[id('1')].title = 'FR-PROJ-001 — Create\ta\u200b pro\u2028ject'
    expect((await respawn()).code).toBe(0)

    const same = await resync()

    expect([same.code, same.writes, storyOf(same).title]).toEqual([0, [], undefined])
    pages[id('1')].title = 'FR-PROJ-001 — Start\ta project'
    expect(await resync()).toMatchObject({ code: 0, writes: [COMMENT, PUT] })
    expect(story().summary).toBe('FR-PROJ-001: Start a project')
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
  })

  // Written, it would take the link to the FR page and the marker into the code, and no search would find the Story again
  it('a block of code that is never closed is refused before anything is written, by a re-sync and by spawn', async () => {
    const held = structuredClone(blocks())
    setCell('Description', 'Creates it.\n\n```\nlet a = 1')

    for (const option of [['--dry-run'], []]) {
      const refused = await resync(...option)

      expect([refused.code, refused.writes]).toEqual([2, []])
      expect(refused.text).toContain('its section "Objective" opens a block of code (a line of three backticks) that it never closes')
    }
    expect(blocks()).toEqual(held)

    const refused = await respawn()
    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('that it never closes')
  })

  it.each(['1. ```bash\n   let a = 1\n   ```\n2. then', '- ```\n  let a = 1\n  ```', '> - ```\n>   let a = 1\n>   ```'])(
    'a block of code in a list is spawned, and has nothing to change after: %j',
    async (description) => {
      setCell('Description', description)

      expect((await respawn()).code).toBe(0)

      expect(await resync()).toMatchObject({ code: 0, writes: [] })
      setCell('Description', 'Creates it for a team.')
      expect(await resync()).toMatchObject({ code: 0, writes: [COMMENT, PUT] })
      expect(blocks().filter((block) => wordsOf(block).includes('sf-srs-story:'))).toHaveLength(1)
    }
  )

  it.each([
    ['is too long for Jira', 'long '.repeat(9000)],
    ['holds a block of code that is never closed', 'Creates it for a team.\n\n```\nlet a = 1']
  ])('a Story in progress whose FR %s only needs a comment: it gets it, once', async (_name, description) => {
    story().status = '10003'
    const held = structuredClone(blocks())
    setCell('Description', description)

    const told = await resync()

    expect([told.code, told.writes, Object.keys(outcomes(told))]).toEqual([0, [COMMENT], ['Objective']])
    expect(await resync()).toMatchObject({ code: 0, writes: [] })
    expect(blocks()).toEqual(held)
  })
})
