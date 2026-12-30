import { spawn as spawnProcess } from 'child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

import { frChangeLine } from '../../../builders/srs/templates/pages/fr.tpl'
import { STORY_HEADINGS } from '../../../builders/srs/templates/tickets/story.tpl'
import { type RawContent } from '../../../builders/srs/types'
import { parseEpicPage, parseFrPage } from '../../../srs/spawn/page-content'
import { type StoryFromPages, storySpecFromPages } from '../../../srs/spawn/story-spec'
import { freshStory, hashOf, MANAGED_KEYS, parseStoryBody } from '../../../srs/story-body'
import { execFileSync } from '../../helpers/bounded-child'
import {
  allowComments,
  allowCreations,
  allowLinks,
  allowMoves,
  allowReleases,
  buildSandbox,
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
 * `sf srs spawn` on Jira (#1579, TC-BRD-021): the real command, workflow-cli.sh and jira-cli.sh. Only the SRS, a file, and Jira, the stub site, are replaced.
 * The search of that site knows no new ticket until a test says so, as a real index does for some seconds.
 */
jest.setTimeout(300_000)

const ROOT = path.resolve(__dirname, '../../../..')
const ENTRY = path.join(ROOT, 'src/__tests__/helpers/spawn-from-file.ts')
const TSX = pathToFileURL(require.resolve('tsx')).href
const CREATE = 'POST /rest/api/3/issue'
const PUT = 'PUT /rest/api/3/issue/PROJ-3'

let s: Sandbox
let site: Site
let pages: Record<string, FilePage>
beforeAll(async () => {
  s = await buildSandbox()
  cpSync(path.join(ROOT, 'scaffolds/skills-templates/workflow'), path.join(s.project, '.claude/skills/sf-workflow'), { recursive: true })
  execFileSync('git', ['init', '--quiet', s.project])
  // `milestone assign` looks for the open pull requests of the ticket: there is none
  writeFileSync(path.join(s.bin, 'gh'), `#!/bin/bash\n[[ "$1 $2" == 'pr list' ]] && echo '[]'\n`, { mode: 0o755 })
})
afterAll(() => removeSandbox(s))

const id = (letter: string): string => letter.repeat(32)
const cell = (blocks: RawContent['blocks'], field: string): string[] => blocks[0].rows!.find(([name]) => name === field)!
const fr = (number: number, title: string, text: string): FilePage => ({
  title: `FR-PROJ-00${number} — ${title}`,
  children: [],
  blocks: [
    {
      kind: 'table',
      text: '',
      rows: [
        ['Field', 'Value'],
        ['Description', text],
        ['Priority', 'P1'],
        ['Complexity', 'low'],
        ['Acceptance Criteria', '• Names a project\n• Says *why*'],
        ['Validation Rules', '• 80 characters | at most']
      ]
    }
  ]
})
beforeEach(() => {
  rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true })
  site = allowCreations(siteOf('team-managed', 'solo'))
  for (let number = 1; number < 10; number++) allowComments(allowMoves(site, `PROJ-${number}`), `PROJ-${number}`)
  pages = {
    [id('a')]: { title: 'Projects', children: [id('b')], blocks: [] },
    [id('b')]: {
      title: 'v1 — First',
      children: [id('1'), id('2')],
      blocks: [
        { kind: 'heading', text: 'Business Value' },
        { kind: 'paragraph', text: 'Know what is built.' }
      ] as RawContent['blocks']
    },
    [id('1')]: fr(1, 'Create a project', 'Creates it. Compares with FR-PROJ-002.\n\n* once\n* or twice'),
    [id('2')]: fr(2, 'Rename a project', 'Renames it.')
  }
})

/** The Story of an FR page alone, as the SRS proposes it. */
const storyOf = (page: FilePage): StoryFromPages =>
  storySpecFromPages({
    fr: { id: 'FR-PROJ-001', title: 'Create a project' },
    page: parseFrPage({ pageId: '', title: '', url: '', blocks: page.blocks }),
    feature: parseEpicPage({ pageId: '', title: '', url: '', blocks: [] }),
    frPageUrl: `https://www.notion.so/${id('1')}`,
    holderPageUrl: `https://www.notion.so/${id('b')}`
  })

interface Run {
  code: number | null
  text: string
  /** The creations Jira was asked for. */
  sent: number
  requests: string[]
}
async function spawn(...options: string[]): Promise<Run> {
  const file = path.join(s.dir, 'srs.json')
  writeFileSync(file, JSON.stringify(pages))
  writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify({ ...manifestOf('solo'), tools: { srs: { backend: FILE_BACKEND } } }))
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ATLASSIAN|JIRA|SF|GITHUB|GH|GIT)_|_proxy$/i.test(name)))
  const env = { ...clean, ...(await serveSite(s, site)), NO_COLOR: '1' }
  const args = ['--import', TSX, ENTRY, file, '--epic', 'projects', ...(options.includes('--amendment') ? [] : ['--version', 'v1 — First']), ...options]
  const run = await new Promise<{ code: number | null; text: string }>((resolve) => {
    // A group of its own: a signal ends the command and everything it started, as a closed terminal does
    const child = spawnProcess(process.execPath, args, { cwd: s.project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const end = (signal: NodeJS.Signals): void => void process.kill(-(child.pid as number), signal)
    const late = setTimeout(end, 120_000, 'SIGKILL')
    let text = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (text += String(chunk)))
    s.running.end = end
    child.on('close', (code) => {
      clearTimeout(late)
      s.running.end = undefined
      resolve({ code, text })
    })
  })
  expectNoPrivate(run.text)
  const { requests } = seen(s)
  return { ...run, requests, sent: requests.filter((request) => request === CREATE).length }
}

const stories = (): string[] => Object.keys(site.issues).filter((key) => site.issues[key].type === '10011')
/** The index knows everything. */
const catchUp = (): void => void (site.indexed = {})
/** The nth creation of the next run ends as `gives` says, after Jira made it or not. */
const onCreation = (nth: number, applied: boolean, gives: SiteEvent['gives']): void => {
  let seenSoFar = 0
  site.before = (_call, _site, request) => (request === CREATE && ++seenSoFar === nth ? { applied, gives } : undefined)
}

describe('spawn on Jira', () => {
  it('creates the Epic and its Stories, and a second run at once creates nothing', async () => {
    const first = await spawn()

    expect(first.text).toContain('spawn: created 2, reused 0, skipped 0 Story ticket(s) under PROJ-1.')
    expect([first.code, first.sent]).toEqual([0, 3])
    // Each level was set, and the answer of Jira to it was understood
    expect(first.text).toContain('spawn: every created Story carries its complexity.\n')
    expect(first.text).not.toContain('not set')
    expect(Object.entries(site.issues).map(([key, { type, parent, labels, summary }]) => [key, type, parent, labels, summary])).toEqual([
      ['PROJ-1', '10010', undefined, [], 'Projects - v1 — First'],
      ['PROJ-2', '10011', 'PROJ-1', ['complexity:low'], 'FR-PROJ-001: Create a project'],
      ['PROJ-3', '10011', 'PROJ-1', ['complexity:low'], 'FR-PROJ-002: Rename a project']
    ])
    expect(Object.values(site.indexed)).toEqual([null, null, null])

    const second = await spawn()

    expect(second.text).toContain('spawn: created 0, reused 2, skipped 0 Story ticket(s) under PROJ-1.')
    expect([second.code, second.sent]).toEqual([0, 0])
  })

  it('writes in each Story the hashes of the text Jira gives back, not of the text it was given', async () => {
    await spawn()
    const file = path.join(s.dir, 'description.json')
    writeFileSync(file, JSON.stringify(site.issues['PROJ-2'].description))
    const back = execFileSync('jq', ['-r', '-L', path.join(path.dirname(s.cli), 'lib'), 'include "adf"; to_markdown', file], { encoding: 'utf8' })

    const { marker, sections } = parseStoryBody(back)

    const read = MANAGED_KEYS.map((key) => [key, hashOf(sections.find(({ heading }) => heading === STORY_HEADINGS[key])?.text ?? 'none')])
    expect(MANAGED_KEYS.map((key) => [key, marker?.hashes[key]])).toEqual(read)
    // Jira does give one of them back otherwise, or this would prove nothing
    const sent = freshStory('FR-PROJ-001', storyOf(pages[id('1')]))
    expect(sent.sections.filter(({ key, content }) => key !== 'dependencies' && hashOf(content) !== marker?.hashes[key]).map(({ key }) => key)).toContain('objective')
  })

  it.each<[string, SiteEvent['gives']]>([
    ['its answer was lost', 'lost'],
    ['Jira answered 500', 500],
    ['the run was killed', 'SIGKILL']
  ])('a Story that exists while %s is never created a second time', async (_name, gives) => {
    onCreation(3, true, gives)
    const cut = await spawn()
    expect([cut.code === 0, cut.sent, stories()]).toEqual([false, 3, ['PROJ-2', 'PROJ-3']])
    site.before = undefined

    // The index still knows nothing: the run stops, and says why
    const early = await spawn()
    expect([early.code, early.sent]).toEqual([10, 0])
    expect(early.text).toContain('Jira did not say whether it created a ticket this clone just sent')
    expect(early.text).toContain('Nothing was created.')

    catchUp()
    const late = await spawn()
    expect([late.code, late.sent, stories()]).toEqual([0, 0, ['PROJ-2', 'PROJ-3']])
    expect(late.text).toContain('reused 2')
  })

  it('nor is an Epic', async () => {
    onCreation(1, true, 'SIGKILL')
    await spawn()
    site.before = undefined
    expect((await spawn()).code).toBe(10)

    catchUp()
    const late = await spawn()

    expect([late.code, late.sent]).toEqual([0, 2])
    expect(late.text).toContain('planning Story tickets under the existing Epic PROJ-1')
    expect(Object.values(site.issues).map(({ parent }) => parent)).toEqual([undefined, 'PROJ-1', 'PROJ-1'])
  })

  it('a run that is cut between two Stories goes on with the ones that are left', async () => {
    onCreation(3, false, 400)
    const cut = await spawn()
    expect([cut.code, stories()]).toEqual([8, ['PROJ-2']])
    site.before = undefined

    const next = await spawn()

    expect([next.code, next.sent, stories()]).toEqual([0, 1, ['PROJ-2', 'PROJ-3']])
  })

  it('a search that fails stops the run before anything is created', async () => {
    site.onSearch = () => 500

    const run = await spawn()

    expect([run.code, run.sent]).toEqual([10, 0])
    expect(run.text).toContain('This is a failure, not an empty list')
  })

  it('a Story that only cites an FR is not the one of that FR', async () => {
    pages[id('b')].children = [id('1')]
    await spawn()
    catchUp()
    expect(wordsOf(site.issues['PROJ-2'].description)).toContain('FR-PROJ-002')
    pages[id('b')].children = [id('1'), id('2')]

    const run = await spawn()

    expect([run.code, run.sent, stories()]).toEqual([0, 1, ['PROJ-2', 'PROJ-3']])
    expect(site.issues['PROJ-3'].summary).toBe('FR-PROJ-002: Rename a project')
  })

  it('a Story with no parent is linked, and one of another Epic is never moved', async () => {
    await spawn()
    catchUp()
    delete site.issues['PROJ-3'].parent
    allowLinks(site, 'PROJ-3')
    site.answers = { [PUT]: 400 }
    const refused = await spawn()
    expect([refused.code, refused.sent]).toEqual([8, 0])
    expect(refused.text).toContain('PROJ-3 was not linked to PROJ-1')
    expect(refused.text).toContain('workflow-cli.sh link-subtask PROJ-1 PROJ-3')

    site.answers = {}
    const linked = await spawn()
    expect([linked.code, linked.sent, site.issues['PROJ-3'].parent]).toEqual([0, 0, 'PROJ-1'])

    site.issues['PROJ-9'] = { ...site.issues['PROJ-1'], summary: 'Another version', description: null }
    site.issues['PROJ-3'].parent = 'PROJ-9'
    const moved = await spawn()
    expect([moved.code, moved.sent, site.issues['PROJ-3'].parent]).toEqual([10, 0, 'PROJ-9'])
    expect(moved.text).toContain('PROJ-9')
  })

  it.each([['--dry-run'], ['']])('a text Jira cannot hold stops the run before anything is created, and is named (%s)', async (option) => {
    cell(pages[id('2')].blocks, 'Description')[1] = 'long '.repeat(9000)

    const run = await spawn(...[option].filter(Boolean))

    expect([run.code, run.sent, site.issues]).toEqual([2, 0, {}])
    expect(run.text).toContain('✗ spawn: FR-PROJ-002: ')
    expect(run.text).not.toContain('✗ spawn: FR-PROJ-001: ')
    expect(run.text).toContain('Nothing was created. If a text is too long, shorten its SRS page')
  })

  it('nor the text of the Epic', async () => {
    pages[id('b')].blocks.push({ kind: 'paragraph', text: 'long '.repeat(9000) } as RawContent['blocks'][number])

    const run = await spawn()

    expect([run.code, run.sent, site.issues]).toEqual([2, 0, {}])
    expect(run.text).toContain('✗ spawn: the Epic « Projects - v1 — First »: ')
  })

  it('nor the text of an amendment', async () => {
    await spawn()
    cell(pages[id('1')].blocks, 'Description')[1] = 'long '.repeat(9000)
    pages[id('1')].blocks.push({ kind: 'heading', text: 'Changes' } as RawContent['blocks'][number], { kind: 'list', text: frChangeLine('PROJ-9', 'names it once') } as RawContent['blocks'][number])

    for (const option of [['--dry-run'], []]) {
      const run = await spawn('--amendment', '--drafting-ticket', 'PROJ-9', ...option)

      expect([run.code, run.sent, stories()]).toEqual([2, 0, ['PROJ-2', 'PROJ-3']])
      expect(run.text).toContain('✗ spawn: the amendment Story: ')
      expect(run.text).toContain('Nothing was created.')
    }
  })

  it.each([[['1']], [['1', '2']]])('an FR that gets another id keeps its Story, once this clone forgot its tickets (pages %j)', async (letters) => {
    pages[id('b')].children = letters.map(id)
    await spawn()
    const before = Object.keys(site.issues)
    catchUp()
    rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true })
    pages[id('1')].title = 'FR-PROJ-007 — Create a project'

    const run = await spawn()

    expect([run.code, run.sent, Object.keys(site.issues)]).toEqual([0, 0, before])
    expect(run.text).toContain('FR-PROJ-007: exists PROJ-2, skipped')
  })

  it('a Story that was left without its complexity is named, with the command, and is not written', async () => {
    await spawn()
    site.issues['PROJ-3'].labels = []

    const run = await spawn()

    expect([run.code, run.sent, site.issues['PROJ-3'].labels]).toEqual([0, 0, []])
    expect(run.text).toContain('1 Story ticket(s) that already existed have no complexity label. Set the one of the SRS with:\n  workflow-cli.sh retag PROJ-3 low\n')

    site.issues['PROJ-3'].status = '10007'
    expect((await spawn()).text).not.toContain('no complexity label')
  })

  it('so is the Story of an amendment', async () => {
    await spawn()
    pages[id('1')].blocks.push({ kind: 'heading', text: 'Changes' } as RawContent['blocks'][number], { kind: 'list', text: frChangeLine('PROJ-9', 'names it once') } as RawContent['blocks'][number])
    await spawn('--amendment', '--drafting-ticket', 'PROJ-9')
    const labelled = await spawn('--amendment', '--drafting-ticket', 'PROJ-9')
    expect(labelled.text).not.toContain('no complexity label')
    site.issues['PROJ-4'].labels = []

    const run = await spawn('--amendment', '--drafting-ticket', 'PROJ-9')

    expect([run.code, site.issues['PROJ-4'].labels]).toEqual([0, []])
    expect(run.text).toContain('workflow-cli.sh retag PROJ-4 low\n')
  })

  it('a second spawn in the clone is refused while one runs, and only a run that writes takes the lock', async () => {
    const folder = path.join(s.project, '.git/saasfoundry')
    const lock = path.join(folder, 'srs-spawn.lock')
    mkdirSync(folder, { recursive: true })
    writeFileSync(lock, `${process.pid}\n`)

    for (const options of [[], ['--amendment', '--drafting-ticket', 'PROJ-9']]) {
      const refused = await spawn(...options)
      expect([refused.code, refused.requests]).toEqual([10, []])
      expect(refused.text).toContain(`another spawn may be running in this clone (process ${process.pid}).`)
      expect(refused.text).toMatch(/If none runs, remove \S+saasfoundry\/srs-spawn\.lock\n/)
    }
    expect((await spawn('--dry-run')).code).toBe(0)
    expect(readFileSync(lock, 'utf8')).toBe(`${process.pid}\n`)

    // A run that was killed while it took a dead lock over leaves two files, and only a person removes them
    writeFileSync(lock, '999999999\n')
    writeFileSync(`${lock}.takeover`, '999999999\n')
    const stuck = await spawn()
    expect([stuck.code, stuck.requests]).toEqual([10, []])
    expect(stuck.text).toContain('another spawn may be running in this clone.')
    expect(stuck.text).toMatch(/If none runs, remove \S+srs-spawn\.lock and \S+srs-spawn\.lock\.takeover\n/)

    rmSync(lock)
    rmSync(`${lock}.takeover`)
    let held: string | undefined
    site.before = (_call, _site, request) => void (request === CREATE && (held ??= readFileSync(lock, 'utf8')))
    expect((await spawn()).code).toBe(0)
    expect(held).toMatch(/^\d+\n$/)
    expect(existsSync(lock)).toBe(false)
  })

  it('--milestone creates the version, puts every ticket in it and links the page; a second run finds it all there', async () => {
    allowReleases(site, ['PROJ-1', 'PROJ-2', 'PROJ-3'])

    const first = await spawn('--milestone', 'v1.0.0')

    expect([first.code, first.sent]).toEqual([0, 3])
    expect(first.text).toContain('✓ milestone « v1.0.0 » created')
    expect(site.versions.map(({ id: version, name }) => [version, name])).toEqual([
      ['1', undefined],
      ['201', 'v1.0.0']
    ])
    expect(Object.values(site.issues).map(({ fixVersions }) => fixVersions)).toEqual([['201'], ['201'], ['201']])
    const record = { pages: [`https://www.notion.so/${id('b')}`], framed: null, acknowledged: [] }
    expect(site.projectProperties).toEqual({ 'sf.milestone.201': record })

    catchUp()
    const second = await spawn('--milestone', 'v1.0.0')
    expect([second.code, second.sent, site.versions.length, site.projectProperties]).toEqual([0, 0, 2, { 'sf.milestone.201': record }])
    expect(second.text).toContain('✓ milestone « v1.0.0 » reused')
  })

  it('a version Jira does not let the account create stops the run before anything is created', async () => {
    allowReleases(site, [])
    site.permissions.ADMINISTER_PROJECTS = false

    const run = await spawn('--milestone', 'v1.0.0')

    expect([run.code, run.sent, site.issues]).toEqual([8, 0, {}])
    expect(run.text).toContain('That takes the Jira permission Administer projects on PROJ, or Administer Jira')
  })

  it('an amendment is made for a ticket with a key, once', async () => {
    await spawn()
    pages[id('1')].blocks.push({ kind: 'heading', text: 'Changes' } as RawContent['blocks'][number], { kind: 'list', text: frChangeLine('PROJ-9', 'names it once') } as RawContent['blocks'][number])

    const first = await spawn('--amendment', '--drafting-ticket', 'PROJ-9')
    expect([first.code, first.sent]).toEqual([0, 1])
    expect(site.issues['PROJ-4']).toMatchObject({ parent: 'PROJ-1', type: '10011' })

    const second = await spawn('--amendment', '--drafting-ticket', 'PROJ-9')
    expect([second.code, second.sent]).toEqual([0, 0])
    expect(second.text).toContain('exists PROJ-4')
  })

  it('leaves no text in the temporary folder', () => {
    expect(existsSync(path.join(s.dir, 'tmp'))).toBe(true)
    mkdirSync(path.join(s.dir, 'tmp'), { recursive: true })
    expect(execFileSync('/bin/ls', [path.join(s.dir, 'tmp')], { encoding: 'utf8' })).not.toMatch(/sf-held-text/)
  })
})
