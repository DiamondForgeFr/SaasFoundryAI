import { execFile } from 'child_process'
import { rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { installCreationScripts } from '../../helpers/creation-scripts'
import {
  allowComments,
  allowCreations,
  allowMoves,
  buildSandbox,
  expectNoPrivate,
  type Kind,
  type Manifest,
  manifestOf,
  type Preset,
  removeSandbox,
  type Sandbox,
  seen,
  serveSite,
  type Site,
  type SiteComment,
  siteOf,
  type SitePerson
} from '../../helpers/jira-site-stub'

/**
 * A spike on a Jira board (#1579, slice 6): the real workflow-cli.sh and the real jira-cli.sh, on the stub site, in one project that keeps its files from a run
 * to the next. Every state a spike can reach there has its way out, an interrupted decision is finished by the same command, and what a person typed in the
 * editor of Jira is never read as another decision. The search of the site does not know a ticket that was just created.
 */
jest.setTimeout(900_000)

const SPIKE = 'PROJ-1'
const LED = 'PROJ-2'
const TYPE = '10015'
const CREATE = 'POST /rest/api/3/issue'

let s: Sandbox
let script: string
beforeAll(async () => {
  s = await buildSandbox()
  script = installCreationScripts(s.project).workflow
  execFileSync('git', ['init', '--quiet', s.project])
})
beforeEach(() => rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true }))
afterAll(() => removeSandbox(s))

const manifestFor = (preset: Preset): Manifest => {
  const manifest = manifestOf(preset)
  manifest.workflow.issueTypes.push({ name: 'sf-spike' })
  if (manifest.workflow.jira) manifest.workflow.jira.types['sf-spike'] = { id: TYPE }
  return manifest
}
const siteFor = (kind: Kind = 'team-managed', preset: Preset = 'solo'): Site => {
  const site = allowCreations(siteOf(kind, preset))
  site.types.push({ ...site.types[1], id: TYPE })
  for (const key of [SPIKE, LED, 'PROJ-3']) allowComments(allowMoves(site, key), key)
  return site
}

interface Run {
  code: number
  stdout: string
  stderr: string
  text: string
  writes: string[]
}
async function run(site: Site, args: string[], { preset = 'solo', input = '' }: { preset?: Preset; input?: string } = {}): Promise<Run> {
  const env = await serveSite(s, site)
  writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify(manifestFor(preset)))
  const done = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile('/bin/bash', [script, ...args], { cwd: s.project, env: { ...env, NO_COLOR: '1' }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr })
    )
    child.stdin?.end(input)
  })
  const text = `${done.stdout}\n${done.stderr}`
  expectNoPrivate(text)
  const { requests } = seen(s)
  return { ...done, text, writes: requests.filter((request) => !request.startsWith('GET ') && !request.endsWith('/search/jql')) }
}
const ok = async (site: Site, args: string[], options: { preset?: Preset; input?: string } = {}): Promise<Run> => {
  const result = await run(site, args, options)
  expect([args, result.code, result.code === 0 ? '' : result.text]).toEqual([args, 0, ''])
  return result
}
const tokenOf = async (site: Site, preset: Preset = 'solo'): Promise<string> => /--from (\d+-[0-9a-f]{12})/.exec((await ok(site, ['spike', 'show', SPIKE], { preset })).stderr)?.[1] ?? 'none'
const started = async (kind: Kind = 'team-managed', preset: Preset = 'solo'): Promise<Site> => {
  const site = siteFor(kind, preset)
  await ok(site, ['create-ticket', 'spike', 'Can it work offline?'], { preset })
  await ok(site, ['update-status', SPIKE, 'In progress'], { preset })
  return site
}

const at = (site: Site, preset: Preset = 'solo', key = SPIKE): unknown[] => {
  const ids = Object.entries(manifestFor(preset).workflow.jira?.statuses ?? {})
  const { status, reason } = site.issues[key].properties['sf.workflow'] as { status: string; reason?: string }
  return [ids.find(([, { id }]) => id === site.issues[key].status)?.[0], status, reason]
}
const DROP = ['decide', SPIKE, 'drop', '--reason', 'Nobody asks for it.']
const GO = ['decide', SPIKE, 'go', '--ticket', 'task', '--internal', '--complexity', 'low', '--title', 'Keep the drafts offline', '--reason', 'It is **worth** it.']
const PARK = ['decide', SPIKE, 'park', '--reason', 'Not now.']
const comments = (site: Site): SiteComment[] => site.issues[SPIKE].comments ?? []
/** What a person does in the editor: a text of the last comment, or of a description, is replaced by another one. */
const typed = (node: unknown, from: string, to: string): unknown => {
  const before = JSON.stringify(node)
  expect(before).toContain(JSON.stringify(from).slice(1, -1))
  return JSON.parse(before.replace(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1)))
}
const edit = (site: Site, from: string, to: string): void => {
  const last = comments(site)[comments(site).length - 1]
  last.body = typed(last.body, from, to)
}

describe('the life of a spike, each state with its way out', () => {
  it.each<[Kind, Preset]>([
    ['team-managed', 'solo'],
    ['team-managed', 'team'],
    ['company-managed', 'solo'],
    ['company-managed', 'team']
  ])('%s, %s', async (kind, preset) => {
    const site = siteFor(kind, preset)
    const cli = (...args: string[]): Promise<Run> => ok(site, args, { preset })
    const record = async (text: string): Promise<Run> => ok(site, ['spike', 'record', SPIKE, '--from', await tokenOf(site, preset), '--body-file', '-'], { preset, input: text })

    // Created with its record, found by a word, and started
    await cli('create-ticket', 'spike', 'Can it work offline?')
    expect([site.issues[SPIKE].type, comments(site).length]).toEqual([TYPE, 1])
    await record('### Problem\n\nThe trains have *no* network.\n')
    expect((await cli('spike', 'search', 'trains')).stdout).toContain(`${SPIKE} Can it work offline?`)
    await cli('update-status', SPIKE, 'In progress')

    // Parked, then dropped from Backlog: no transition of a company-managed project leads there
    await cli('decide', SPIKE, 'park', '--reason', 'Not now.', '--from', await tokenOf(site, preset))
    expect(at(site, preset)).toEqual(['Backlog', 'Backlog', undefined])
    await cli(...DROP, '--from', await tokenOf(site, preset))
    expect(at(site, preset)).toEqual(['Done', 'Done', 'not_planned'])
    expect((await cli('spike', 'search', 'trains')).stdout).toContain('Decision: drop')

    // Revived from Done, answered, revived again: the reason of a closing goes with it
    await cli('spike', 'revive', SPIKE, '--reason', 'Two customers asked.', '--from', await tokenOf(site, preset))
    expect(at(site, preset)).toEqual(['In Progress', 'In Progress', undefined])
    await cli('decide', SPIKE, 'answered', '--answer', 'Yes.', '--evidence', 'A trial.', '--from', await tokenOf(site, preset))
    expect(at(site, preset)).toEqual(['Done', 'Done', 'completed'])
    await cli('spike', 'revive', SPIKE, '--reason', 'The trial was wrong.', '--from', await tokenOf(site, preset))

    // Parked and revived, then go
    await cli('decide', SPIKE, 'park', '--reason', 'After the summer.', '--until', '2999-01-01', '--from', await tokenOf(site, preset))
    await cli('spike', 'revive', SPIKE, '--reason', 'It is time.', '--from', await tokenOf(site, preset))
    await cli(...GO, '--from', await tokenOf(site, preset))
    expect(at(site, preset)).toEqual(['Done', 'Done', 'completed'])
    expect(site.issues[LED]).toMatchObject({ summary: 'Keep the drafts offline', type: '10012', labels: expect.arrayContaining(['internal', 'complexity:low']) })
    expect((await cli('spike', 'search', 'offline', 'trains')).stdout).toContain(`Led to: ${LED}`)
    expect(Object.keys(site.issues)).toEqual([SPIKE, LED])
  })

  it('waits for a release that is to come, and for none that is over or not there (#1580)', async () => {
    const site = await started()
    site.versions = [
      { id: '101', archived: false, name: 'v1.6.0' },
      { id: '103', archived: false, released: true, name: 'v1.5.0' }
    ]
    const park = async (name: string): Promise<Run> => run(site, [...PARK, '--until-milestone', name, '--from', await tokenOf(site)])

    for (const [name, said] of [
      ['v1.5.0', "The milestone 'v1.5.0' is closed"],
      ['v9', "There is no milestone 'v9'"]
    ]) {
      const refused = await park(name)
      expect([refused.code, refused.writes]).toEqual([1, []])
      expect(refused.text).toContain(said)
    }
    expect((await park('v1.6.0')).code).toBe(0)
    expect(at(site)[0]).toBe('Backlog')
    expect(JSON.stringify(comments(site))).toContain('milestone v1.6.0')
  })
})

describe('a decision that was interrupted', () => {
  /** Cuts the nth write of a run: the connection is lost, before or after Jira did what it was asked. */
  const cutAt = (site: Site, write: number, applied: boolean): (() => string | undefined) => {
    let count = 0
    let cut: string | undefined
    site.before = (_call, _site, request) => {
      if (request.startsWith('GET ') || request.endsWith('/search/jql')) return
      count += 1
      if (count !== write) return
      cut = request
      return { applied, gives: 'lost' }
    }
    return () => cut
  }

  it.each<[string, string[], unknown[]]>([
    ['go', GO, ['Done', 'Done', 'completed']],
    ['drop', DROP, ['Done', 'Done', 'not_planned']],
    ['park', PARK, ['Backlog', 'Backlog', undefined]]
  ])('%s, cut at each of its writes, is finished by the same command, and nothing is created twice', async (word, decision, end) => {
    const cuts: string[] = []
    for (const applied of [true, false]) {
      for (let write = 1; ; write += 1) {
        rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true })
        const site = await started()
        const args = [...decision, '--from', await tokenOf(site)]
        const cut = cutAt(site, write, applied)
        await run(site, args)
        site.before = undefined
        const request = cut()
        if (request === undefined) break
        cuts.push(request)
        // A creation nobody got the answer of is waited for until the search of Jira knows the ticket: never taken for "not created"
        if (request === CREATE) {
          const waiting = await run(site, args)
          expect([waiting.code, waiting.writes.includes(CREATE), waiting.text]).toEqual([1, false, expect.stringContaining('It is not known whether the ticket was already created')])
          if (applied) site.indexed = {}
          else rmSync(path.join(s.project, '.git/saasfoundry/jira-sent'), { recursive: true })
        }
        await ok(site, args)
        expect([word, write, applied, at(site), Object.keys(site.issues)]).toEqual([word, write, applied, end, word === 'go' ? [SPIKE, LED] : [SPIKE]])
        const recorded = comments(site).filter(({ body }) => JSON.stringify(body).includes(`Decision: ${word}`)).length
        expect([word, write, recorded]).toEqual([word, write, word === 'go' ? 2 : 1])
      }
    }
    expect(new Set(cuts).size).toBeGreaterThanOrEqual(word === 'go' ? 4 : 3)
  })

  it('a revival cut after its record is finished by the same command', async () => {
    const site = await started('company-managed')
    await ok(site, [...DROP, '--from', await tokenOf(site)])
    const args = ['spike', 'revive', SPIKE, '--reason', 'Two customers asked.', '--from', await tokenOf(site)]
    const cut = cutAt(site, 4, false)
    const stopped = await run(site, args)
    expect([stopped.code, cut()?.includes('/transitions')]).toEqual([1, true])
    site.before = undefined
    await ok(site, args)
    expect(at(site)).toEqual(['In Progress', 'In Progress', undefined])
  })
})

describe('a closing by two moves, whose second one is not made', () => {
  const half = async (event: 'asks' | 400 | 'lost'): Promise<{ site: Site; stopped: Run }> => {
    const site = await started('company-managed')
    await ok(site, [...PARK, '--from', await tokenOf(site)])
    const done = manifestFor('solo').workflow.jira?.statuses.Done.id
    const transitions = site.workflows.main.transitions as { to: string; onIssue?: unknown }[]
    const last = transitions.filter(({ to }) => to === done)
    expect(last.length).toBeGreaterThan(0)
    const args = [...DROP, '--from', await tokenOf(site)]
    let moves = 0
    if (event === 'asks') for (const way of last) way.onIssue = { hasScreen: true, fields: { customfield_1: { required: true, hasDefaultValue: false } } }
    else site.before = (_call, _site, request) => (request.startsWith('POST ') && request.endsWith('/transitions') && ++moves === 2 ? { applied: false, gives: event } : undefined)
    const stopped = await run(site, args)
    for (const way of last) delete way.onIssue
    site.before = undefined
    expect([stopped.code, at(site)]).toEqual([1, ['In Progress', 'In Progress', undefined]])
    return { site, stopped }
  }

  it.each(['asks', 400, 'lost'] as const)('%s: it says where the spike is now, not that nothing was done', async (event) => {
    const { site, stopped } = await half(event)
    expect(stopped.stderr).toMatch(/it is at 'In Progress' now|Jira holds 'In Progress' now\. Only its move to 'In Progress' was recorded/)
    expect(stopped.stderr).not.toMatch(/nothing was (sent|recorded)/i)
    await ok(site, ['decide', SPIKE, 'drop', '--finish'])
    expect(at(site)).toEqual(['Done', 'Done', 'not_planned'])
  })

  it('and a drag afterwards: status names what finishes the decision first, and it works', async () => {
    const { site } = await half(400)
    site.issues[SPIKE].status = manifestFor('solo').workflow.jira?.statuses['AI Testing'].id ?? ''
    const told = await run(site, ['status', SPIKE])
    expect(told.stderr).toContain(`decide ${SPIKE} drop --finish`)
    expect(told.stderr).toContain(`Once it is there, to take it up again, on their word: workflow-cli.sh spike revive ${SPIKE}`)
    await ok(site, ['decide', SPIKE, 'drop', '--finish'])
    expect(at(site)).toEqual(['Done', 'Done', 'not_planned'])
    // Dragged once its decision was carried out: it is taken up again, and there is nothing to finish
    site.issues[SPIKE].status = manifestFor('solo').workflow.jira?.statuses['In Progress'].id ?? ''
    expect((await run(site, ['status', SPIKE])).stderr).not.toContain('--finish')
  })
})

describe('whose revision counts', () => {
  const forged = async (change: Pick<SiteComment, 'author' | 'updateAuthor'>): Promise<Run> => {
    const site = await started()
    const body = typed(typed(comments(site)[0].body, 'Revision 1', 'Revision 2'), 'what is wrong or missing today', 'forged words')
    comments(site).push({ id: '39999', body, ...change })
    return ok(site, ['spike', 'show', SPIKE])
  }

  it.each<[string, SitePerson | null | undefined, SitePerson | null | undefined]>([
    ['an app', 'app', undefined],
    ['a customer', 'customer', undefined],
    ['nobody', null, undefined],
    ['a customer, edited by somebody of the site', 'customer', 'atlassian']
  ])('not that of %s', async (_name, author, updateAuthor) => {
    const shown = await forged({ author, updateAuthor })
    expect(shown.stdout).not.toContain('forged words')
    expect(shown.stderr).toContain('1 comment(s)')
    expect(shown.stderr).toContain('their author is not a person with an account of Jira')
  })

  it('that of another person of the site', async () => {
    expect((await forged({ author: 'atlassian' })).stdout).toContain('forged words')
  })

  it.each<[string, SitePerson | null]>([
    ['an app', 'app'],
    ['a customer', 'customer'],
    ['an account that is gone', null]
  ])('one a person wrote and %s edited stops every command, which names it: the one before it does not come back', async (_name, updateAuthor) => {
    const site = await started()
    await ok(site, [...PARK, '--from', await tokenOf(site)])
    const from = await tokenOf(site)
    const parked = comments(site)[1]
    parked.updateAuthor = updateAuthor

    for (const args of [
      ['update-status', SPIKE, 'In progress'],
      [...DROP, '--from', from],
      ['decide', SPIKE, 'park', '--finish'],
      ['spike', 'record', SPIKE, '--from', from, '--body-file', '-'],
      ['spike', 'revive', SPIKE, '--reason', 'Sample', '--from', from],
      ['spike', 'show', SPIKE]
    ]) {
      const refused = await run(site, args, { input: '### Problem\n\nNew words.\n' })
      expect([args, refused.code === 0, refused.writes, refused.stdout.trim()]).toEqual([args, false, [], ''])
      expect(refused.stderr).toContain('an account that does not count')
      expect(refused.stderr).toContain('comment 2 of 2, revision 2')
    }
    const found = await run(site, ['spike', 'search', 'offline'])
    expect([found.code, found.stdout]).toEqual([1, expect.stringContaining('Decision: not known, an account that does not count edited comment 2 of its record')])

    // A person saves it again
    parked.updateAuthor = 'atlassian'
    await ok(site, [...DROP, '--from', from])
  })
})

describe('words typed in the editor of Jira', () => {
  it.each([
    ['on the line of the decision', '- Decision: drop', ' or not'],
    ['on the line of its revision', 'Recorded in: revision 2', ' (see below)']
  ])('%s: the decision is not read as another one, and nothing is done', async (_name, line, words) => {
    const site = await started()
    await ok(site, [...DROP, '--from', await tokenOf(site)])
    const text = line.replace(/^- /, '')
    edit(site, text, `${text}${words}`)

    for (const args of [
      ['decide', SPIKE, 'go', '--drafting', 'new', '--from', await tokenOf(site)],
      ['decide', SPIKE, 'drop', '--finish'],
      ['spike', 'revive', SPIKE, '--reason', 'Sample', '--from', await tokenOf(site)],
      ['update-status', SPIKE, 'In progress']
    ]) {
      const refused = await run(site, args)
      expect([args, refused.code === 0, refused.writes]).toEqual([args, false, []])
      expect(refused.text).toMatch(/edited by hand|the developer decided on spike/)
    }

    edit(site, `${text}${words}`, text)
    await ok(site, ['spike', 'revive', SPIKE, '--reason', 'Sample', '--from', await tokenOf(site)])
  })

  it.each([
    ['the line of the decision is gone', 'Decision: drop', 'Dropped'],
    ['words are typed on the hint of an empty section', 'the developer decides.', 'the developer decides. Go!']
  ])('%s: what to put back is said, and no decision is recorded over it', async (_name, from, to) => {
    const site = await started()
    if (from.startsWith('Decision')) await ok(site, [...DROP, '--from', await tokenOf(site)])
    edit(site, from, to)
    const refused = await run(site, ['decide', SPIKE, 'park', '--reason', 'Sample', '--from', await tokenOf(site)])
    expect([refused.code, refused.writes]).toEqual([1, []])
    expect(refused.text).toContain('Its Decision section opens with the lines of the decision')
    const moved = await run(site, ['update-status', SPIKE, 'Backlog'])
    expect([moved.code === 0, moved.writes]).toEqual([false, []])
    // An update of the brainstorm would carry the section over, into a revision that looks whole
    const updated = await run(site, ['spike', 'record', SPIKE, '--from', await tokenOf(site), '--body-file', '-'], { input: '### Problem\n\nNew words.\n' })
    expect([updated.code, updated.writes]).toEqual([2, []])
    expect(updated.stderr).toContain('Its Decision section opens with the lines of the decision')
  })

  it('on the line that opens a revision: it is said to be damaged, and is not replaced by the one before it', async () => {
    const site = await started()
    await ok(site, [...DROP, '--from', await tokenOf(site)])
    edit(site, 'Revision 2,', 'My revision 2,')
    const shown = await run(site, ['spike', 'show', SPIKE])
    expect([shown.code, shown.stdout.trim()]).toEqual([2, ''])
    expect(shown.stderr).toContain('put back the lines that opened it')
  })

  const line = `Decided in revision 2 of the brainstorm of spike ${SPIKE}.`
  /** The ticket of a go exists, and the record of the spike does not name it yet: the same go again looks for it. */
  const unnamed = async (): Promise<{ site: Site; args: string[] }> => {
    const site = await started()
    const args = [...GO, '--from', await tokenOf(site)]
    site.before = (_call, _site, request) => (request.endsWith('/comment') && site.issues[LED] ? { applied: false, gives: 'lost' } : undefined)
    expect((await run(site, args)).code).toBe(1)
    site.before = undefined
    return { site, args }
  }
  type Block = { type: string; content?: unknown[] }
  const paragraph = (...content: unknown[]): Block => ({ type: 'paragraph', content })
  const words = (text: string, ...marks: string[]): unknown => ({ type: 'text', text, ...(marks.length > 0 && { marks: marks.map((type) => ({ type })) }) })

  it.each<[string, Block[]]>([
    ['cut in two paragraphs', [paragraph(words('Decided in revision 2')), paragraph(words(`of the brainstorm of spike ${SPIKE}.`))]],
    ['cut by a line break', [paragraph(words('Decided in revision 2'), { type: 'hardBreak' }, words(`of the brainstorm of spike ${SPIKE}.`))]],
    ['partly in bold and in italics', [paragraph(words('Decided', 'strong'), words(' in revision 2 of the '), words('brainstorm', 'em'), words(` of spike ${SPIKE}.`))]]
  ])('the line that ties a ticket to its decision, %s: it is still that ticket, and no second one is created', async (_name, blocks) => {
    const { site, args } = await unnamed()
    const description = site.issues[LED].description as { content: Block[] }
    const at = description.content.findIndex((node) => JSON.stringify(node).includes(line))
    expect(at).toBeGreaterThanOrEqual(0)
    description.content.splice(at, 1, ...blocks)
    // Another clone, whose own list of what it created is empty
    rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true })
    site.indexed = {}

    const again = await ok(site, args)
    expect(again.writes).not.toContain(CREATE)
    expect(Object.keys(site.issues)).toEqual([SPIKE, LED])
  })

  it('a ticket that mentions that line does not hide the one that has it', async () => {
    const { site, args } = await unnamed()
    site.indexed = {}
    site.issues['PROJ-3'] = { ...site.issues[LED], id: undefined, summary: 'Follow-up', description: { version: 1, type: 'doc', content: [paragraph(words(`See ${LED}: ${line}`))] } }
    await ok(site, args)
    expect((await ok(site, ['spike', 'search', 'offline'])).stdout).toContain(`Led to: ${LED}`)
  })

  it.each<[string, (site: Site) => void]>([
    ['fails', (site) => (site.onSearch = () => 500)],
    ['is cut', (site) => (site.onSearch = ({ asked }) => ({ body: { issues: [], isLast: false, nextPageToken: `${asked?.nextPageToken ?? 'dummy'}x` } }))]
  ])('the search of the ticket of a go that %s creates nothing, in the go and in its --finish', async (_name, breakSearch) => {
    const site = await started()
    const args = [...GO, '--from', await tokenOf(site)]
    // Only the search of a text: the one of the children of the spike comes before it, and stops the command too
    const broken = (): void => {
      breakSearch(site)
      const answer = site.onSearch
      site.onSearch = (page) => (/parent/i.test(page.asked?.jql ?? '') ? page.answer() : (answer?.(page) ?? 500))
    }
    broken()
    const refused = await run(site, args)
    expect([refused.code, refused.writes, refused.stderr]).toEqual([1, [], expect.stringContaining('It is not known whether the ticket was already created')])

    // The decision is recorded and its ticket is not there
    site.onSearch = undefined
    site.before = (_call, _site, request) => (request === CREATE ? { applied: false, gives: 400 } : undefined)
    expect((await run(site, args)).code).toBe(1)
    site.before = undefined
    broken()
    const unfinished = await run(site, ['decide', SPIKE, 'go', '--finish'])
    expect([unfinished.code, unfinished.writes, unfinished.stderr]).toEqual([1, [], expect.stringContaining('It is not known whether the ticket was already created')])
    expect(Object.keys(site.issues)).toEqual([SPIKE])

    site.onSearch = undefined
    await ok(site, ['decide', SPIKE, 'go', '--finish'])
    expect(Object.keys(site.issues)).toEqual([SPIKE, LED])
  })

  it('on the line that ties a ticket to its decision: no second ticket is created, and the repair is said', async () => {
    const { site, args } = await unnamed()
    site.issues[LED].description = typed(site.issues[LED].description, line, `${line} See the thread.`)

    const refused = await run(site, args)
    expect([refused.code, refused.writes]).toEqual([1, []])
    expect(refused.stderr).toContain(`Words were typed on the line that ties a ticket to this decision, in ${LED}`)
    expect(refused.stderr).toContain(line)

    site.issues[LED].description = typed(site.issues[LED].description, `${line} See the thread.`, line)
    await ok(site, args)
    expect(Object.keys(site.issues)).toEqual([SPIKE, LED])
  })
})

describe('a spike somebody moved in Jira itself, with no guarded move on record', () => {
  const dragged = async (status: string, decided: boolean): Promise<Site> => {
    const site = await started()
    if (decided) await ok(site, [...DROP, '--from', await tokenOf(site)])
    site.issues[SPIKE].status = manifestFor('solo').workflow.jira?.statuses[status].id ?? ''
    site.issues[SPIKE].properties = { sf: site.issues[SPIKE].properties.sf }
    return site
  }

  it.each(['AI Testing', 'Done'])('to %s with no decision: the way out that is named works', async (status) => {
    const site = await dragged(status, false)
    // The files that describe each status are not in the project of the test, so `status` ends with 1 after the advice
    const told = await run(site, ['status', SPIKE])
    expect(told.stderr).toContain(`update-status ${SPIKE} "In progress"`)
    expect(told.stderr).not.toContain('To keep it')
    await ok(site, ['update-status', SPIKE, 'In progress'])
    await ok(site, [...DROP, '--from', await tokenOf(site)])
    expect(at(site)).toEqual(['Done', 'Done', 'not_planned'])
  })

  it.each(['In Progress', 'Done'])('to %s while its decision stands: the two commands that are named work, in that order', async (status) => {
    const finished = await dragged(status, true)
    const told = await run(finished, ['status', SPIKE])
    expect(told.stderr).toContain(`decide ${SPIKE} drop --finish`)
    expect(told.stderr).toContain(`Once it is there, to take it up again, on their word: workflow-cli.sh spike revive ${SPIKE}`)
    expect(told.stderr).not.toContain('To keep it')
    await ok(finished, ['decide', SPIKE, 'drop', '--finish'])
    expect(at(finished)).toEqual(['Done', 'Done', 'not_planned'])

    await ok(finished, ['spike', 'revive', SPIKE, '--reason', 'A customer asks.', '--from', await tokenOf(finished)])
    expect(at(finished).slice(0, 2)).toEqual(['In Progress', 'In Progress'])
  })
})

describe('what is not there on Jira', () => {
  it('spike convert is refused clearly, with nothing sent', async () => {
    const refused = await run(siteFor(), ['spike', 'convert', SPIKE, '--reason', 'It is a question.'])
    expect([refused.code, refused.stdout, refused.writes]).toEqual([2, '', []])
    expect(refused.stderr).toContain('spike convert is not there yet on Jira')
    expect(refused.stderr).toContain(`spike record ${SPIKE} --empty`)
    expect(seen(s).requests).toEqual([])
  })

  it('a ticket whose type was changed in Jira gets its record, and is then a spike like another', async () => {
    const site = siteFor()
    site.issues[SPIKE] = {
      summary: 'Once a task',
      status: '10001',
      type: TYPE,
      labels: [],
      properties: { sf: { type: 'sf-task' }, 'sf.workflow': { status: 'Backlog', at: '2026-12-26T10:00:00Z', by: 'workflow-cli' } }
    }
    await ok(site, ['spike', 'record', SPIKE, '--empty'])
    await ok(site, ['update-status', SPIKE, 'In progress'])
    await ok(site, [...DROP, '--from', await tokenOf(site)])
    expect(at(site)).toEqual(['Done', 'Done', 'not_planned'])
  })

  it('a title Jira would refuse is refused before the decision is recorded', async () => {
    const site = await started()
    const title = `${'x'.repeat(253)}\u{1F600}`
    const from = await tokenOf(site)
    const refused = await run(site, ['decide', SPIKE, 'go', '--ticket', 'task', '--internal', '--title', `${title}x`, '--from', from])
    expect([refused.code, refused.writes]).toEqual([1, []])
    expect(refused.stderr).toContain('1 to 255 characters')
    await ok(site, ['decide', SPIKE, 'go', '--ticket', 'task', '--internal', '--title', title, '--from', from])
  })

  it('an ordinary ticket is closed by no other way than its guards', async () => {
    const site = await started()
    const refused = await run(site, ['update-status', SPIKE, 'Done'])
    expect([refused.code === 0, refused.writes]).toEqual([false, []])
    expect(refused.stderr).toContain(`decide ${SPIKE} <go|answered|park|drop>`)
  })
})
