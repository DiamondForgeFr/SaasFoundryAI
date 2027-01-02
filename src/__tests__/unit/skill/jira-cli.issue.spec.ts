import { readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import path from 'path'

import { buildWorkflowLabels } from '../../../installers/harness-provisioning'

import { execFileSync } from '../../helpers/bounded-child'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'
import { buildSandbox, CLASSIC, type Kind, type Manifest, manifestOf, removeSandbox, runOnSite, type Sandbox, SCOPED, type Site, type SiteIssue, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(180_000)

// FR-BRD-004 (#1578) — the reads of one Jira issue: `jira-cli.sh status`, `get-labels`, `get-complexity`, `get-issue-type` and `get-parent`. `runOnSite`
// checks in every run that nothing was written, that no private value and no French name came out, that no title was an argument and that no file was left.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const RECORD = { status: 'In Progress', at: '2026-12-26T10:00:00Z', by: 'workflow-cli' }
const issue = (change: Partial<SiteIssue> = {}): SiteIssue => ({
  summary: 'Sample ticket',
  status: '10003',
  type: '10011',
  labels: ['complexity:medium', 'nature:internal', 'ui'],
  parent: 'PROJ-4',
  properties: { 'sf.workflow': RECORD },
  ...change
})
const siteWith = (change: Partial<SiteIssue> = {}, kind: Kind = 'team-managed'): Site => ({
  ...siteOf(kind, 'solo'),
  issues: { 'PROJ-12': issue(change), 'PROJ-4': issue({ summary: 'Sample epic', type: '10010', parent: undefined }) }
})
const run = (site: Site, args: string[], manifest: unknown = manifestOf('solo'), env: Record<string, string> = CLASSIC) => runOnSite(sandbox, site, manifest, args, env)
const status = async (site: Site, manifest?: unknown) => {
  const result = await run(site, ['status', 'PROJ-12', '--json'], manifest)
  return { ...result, json: JSON.parse(result.stdout) as Record<string, unknown> }
}

const ISSUE = 'GET /rest/api/3/issue/PROJ-12'
const MYSELF = 'GET /rest/api/3/myself'
const COMMANDS = ['status', 'get-labels', 'get-complexity', 'get-issue-type', 'get-parent', 'get-ticket']
const unread = (ticket: string, error = 'unreadable') => ({ ticket, title: '', state: '', status: '', labels: [], record: null, drift: 'unread', error })

describe('the characters of a title and of a label', () => {
  it('gives none that hides or turns around what is read', async () => {
    const hidden = 'a\u202egnp\u202c\u2066b\u2069\u200b\u200f\u061c\ufeffc\u{e0041}'
    const site = siteWith({ summary: hidden, labels: [hidden] })
    site.issues['PROJ-4'].summary = hidden
    expect(await status(site)).toMatchObject({ code: 0, json: { title: 'agnpbc', labels: ['agnpbc'] } })
    expect((await run(site, ['get-parent', 'PROJ-12'])).stdout).toBe('{"number":"PROJ-4","title":"agnpbc"}\n')
  })

  it('removes the ones lib/adf.jq removes from a text, and no other', () => {
    const lib = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/jira/lib')
    const script = [
      ...['mapping', 'project', 'board'].map((name) => `. "$SF_LIB/${name}.sh"`),
      // Every character up to the end of the first plane, then those around the tags. A line end and a tab have no place on one line.
      `jq -nc -L "$SF_LIB" "include \\"adf\\"; $JIRA_FACT_JQ $JIRA_ISSUE_JQ [range(32; 55296), range(57344; 65536), range(917400; 917700) | . as \\$c | [\\$c] | implode | select(text != adf_clean) | \\$c]"`
    ].join('\n')
    expect(execFileSync('/bin/bash', ['-c', script], { env: { ...process.env, SF_LIB: lib }, encoding: 'utf8' })).toBe('[]\n')
  })
})

/** An answer of the stub site for PROJ-12, changed by hand. */
const answering = (change: (body: { key: string; fields: Record<string, unknown>; properties?: unknown }) => void): Site => {
  const body = {
    key: 'PROJ-12',
    fields: {
      project: { key: 'PROJ' },
      summary: 'Sample ticket',
      status: { id: '10003', statusCategory: { key: 'indeterminate' } },
      labels: ['ui'],
      issuetype: { id: '10011', subtask: false },
      parent: { key: 'PROJ-4', fields: { summary: 'Sample epic' } }
    } as Record<string, unknown>,
    properties: {}
  }
  change(body)
  return { ...siteOf('team-managed', 'solo'), answers: { [ISSUE]: { body } } }
}

describe('every read of a ticket', () => {
  it.each([
    ['status', `${ISSUE}?fields=summary,status,labels,project&properties=sf.workflow&failFast=true`],
    ['get-labels', `${ISSUE}?fields=labels,project&failFast=true`],
    ['get-complexity', `${ISSUE}?fields=labels,project&failFast=true`],
    ['get-issue-type', `${ISSUE}?fields=issuetype,project&properties=sf&failFast=true`],
    ['get-parent', `${ISSUE}?fields=parent,project&failFast=true`]
  ])('%s makes one call, with a classic and with a scoped token, on both kinds of project', async (command, request) => {
    for (const [kind, env] of [
      ['team-managed', CLASSIC],
      ['company-managed', SCOPED]
    ] as const) {
      expect(await run(siteWith({}, kind), [command, 'PROJ-12'], undefined, env)).toMatchObject({ code: 0, stderr: '', requests: [request] })
    }
  })

  const refusals: [string, (site: Site) => void, string][] = [
    ['moved to another project', (site) => Object.assign(site, { moved: { 'PROJ-12': 'OTHER-3' }, issues: { 'OTHER-3': issue() } }), 'is not in project PROJ any more'],
    ['that answers with another number', (site) => Object.assign(site, { moved: { 'PROJ-12': 'PROJ-4' } }), 'Jira answered with another ticket than PROJ-12'],
    ['whose project is another one under the same key', (site) => (site.issues['PROJ-12'].project = 'OTHER'), 'is not in project PROJ any more'],
    ['with a field Jira fails to load', (site) => (site.issues['PROJ-12'].failing = ['labels', 'issuetype', 'parent', 'description']), 'HTTP 500'],
    ['that is not there', (site) => delete site.issues['PROJ-12'], 'PROJ-12 was not found'],
    ['behind a token Jira answers with 404', (site) => (delete site.issues['PROJ-12'], (site.answers = { [MYSELF]: 401 })), 'token expired or lacks a scope (HTTP 401)'],
    ['behind an expired token', (site) => (site.answers = { [ISSUE]: 401 }), 'token expired or lacks a scope (HTTP 401)'],
    ['it may not read', (site) => (site.answers = { [ISSUE]: 403 }), 'HTTP 403'],
    ['behind a rate limit', (site) => (site.answers = { [ISSUE]: 429 }), 'rate limiting']
  ]
  describe.each(COMMANDS)('%s', (command) => {
    it.each(refusals)('gives nothing for a ticket %s', async (_name, change, says) => {
      const site = siteWith()
      change(site)
      const result = await run(site, [command, 'PROJ-12'])
      expect(result).toMatchObject({ code: 1, stdout: '' })
      expect(result.stderr).toContain(says)
      expect(result.stderr).not.toContain('OTHER')
      if (!says.includes('was not found')) expect(result.stderr).toContain('PROJ-12 was not read. This is a failure, not an empty answer.')
    })

    it.each(['proj-12', 'OTHER-12', 'PROJ-0', 'PROJ-012', 'PROJ-12a', 'PROJ-12?expand=x', 'PROJ-1/../../myself', 'PROJ-12\n', '', '12', 'https://canary.atlassian.net/browse/PROJ-12'])(
      'refuses %j before it looks for credentials, and does not repeat it',
      async (ticket) => {
        const result = await run(siteWith(), [command, ticket], undefined, {})
        expect(result).toMatchObject({ code: 1, stdout: '', stderr: 'Error: that is not a ticket of project PROJ: write PROJ-<number>\n', requests: [] })
      }
    )

    it('takes one ticket, and nothing else', async () => {
      for (const args of [[command], [command, 'PROJ-12', 'PROJ-4']]) {
        const result = await run(siteWith(), args)
        expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
        expect(result.stderr).toContain(`usage: jira-cli.sh ${command} <ticket>`)
      }
    })

    it('exits 2 when the manifest names no project, and sends nothing', async () => {
      const result = await run(siteWith(), [command, 'PROJ-12'], { workflow: { tool: 'jira' } })
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(result.stderr).toContain('holds no Jira project key. Run `sf workflow set-ticket-key <KEY>`.')
    })
  })

  it.each([
    ['get-labels', 'no labels', (fields: Record<string, unknown>) => delete fields.labels],
    ['get-labels', 'labels that are null', (fields: Record<string, unknown>) => (fields.labels = null)],
    ['get-labels', 'labels that are a text', (fields: Record<string, unknown>) => (fields.labels = 'ui')],
    ['get-labels', 'a label that is no text', (fields: Record<string, unknown>) => (fields.labels = ['ui', 7])],
    ['get-labels', 'no project', (fields: Record<string, unknown>) => delete fields.project],
    ['get-complexity', 'no labels', (fields: Record<string, unknown>) => delete fields.labels],
    ['status', 'no labels', (fields: Record<string, unknown>) => delete fields.labels],
    ['status', 'no status', (fields: Record<string, unknown>) => delete fields.status],
    ['status', 'a status with no category', (fields: Record<string, unknown>) => (fields.status = { id: '10003' })],
    ['status', 'a status with no id', (fields: Record<string, unknown>) => (fields.status = { statusCategory: { key: 'done' } })],
    ['status', 'no summary', (fields: Record<string, unknown>) => delete fields.summary],
    ['get-issue-type', 'no type', (fields: Record<string, unknown>) => delete fields.issuetype],
    ['get-issue-type', 'a type with no id', (fields: Record<string, unknown>) => (fields.issuetype = { subtask: false })],
    ['get-parent', 'a parent with no key', (fields: Record<string, unknown>) => (fields.parent = { fields: { summary: 'x' } })],
    ['get-parent', 'a parent with no title', (fields: Record<string, unknown>) => (fields.parent = { key: 'PROJ-4' })]
  ])('%s refuses an answer 200 with %s', async (command, _name, change) => {
    const result = await run(
      answering(({ fields }) => change(fields)),
      [command, 'PROJ-12']
    )
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain('Jira did not give PROJ-12 whole')
  })

  const WHOLE = JSON.stringify({ key: 'PROJ-12', fields: { project: { key: 'PROJ' }, labels: ['ui'] } })
  it.each([
    ['empty', ''],
    ['cut', WHOLE.slice(0, -5)],
    ['given twice', `${WHOLE}\n${WHOLE}`],
    ['followed by something else', `${WHOLE}{`],
    ['a page', '<!DOCTYPE html><title>Log in</title>'],
    ['a list', '[]'],
    ['null', 'null'],
    ['a text', '"ui"']
  ])('refuses an answer 200 that is %s', async (_name, raw) => {
    const result = await run({ ...siteWith(), answers: { [ISSUE]: { raw } } }, ['get-labels', 'PROJ-12'])
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain('This is a failure, not an empty answer.')
  })

  it('takes the answer those are made from', async () => {
    expect(await run({ ...siteWith(), answers: { [ISSUE]: { raw: WHOLE } } }, ['get-labels', 'PROJ-12'])).toMatchObject({ code: 0, stdout: 'ui\n' })
  })

  /** Each call of jq in turn fails, or gives nothing with exit 0: what is printed must never pass for an answer. */
  const CALLS: Record<string, number> = { status: 7, 'get-labels': 4, 'get-complexity': 4, 'get-issue-type': 8, 'get-parent': 4, 'get-ticket': 4, 'status --json': 7 }
  describe.each(
    [...COMMANDS, 'status --json'].flatMap((command) => [
      [command, '5'],
      [command, '0']
    ])
  )('%s gives no answer when a jq gives nothing, with exit %s', (command, code) => {
    const [name, ...flags] = command.split(' ')
    const broken = (call: string) => run(siteWith(), [name, 'PROJ-12', ...flags], undefined, { ...CLASSIC, BROKEN_JQ_CALL: call, BROKEN_JQ_EXIT: code })
    const whole = once(() => broken(''))
    eachJqCall({
      calls: CALLS[command],
      count: async () => {
        expect((await whole()).code).toBe(0)
        return (await whole()).jqCalls
      },
      check: async (call) => {
        const result = await broken(String(call))
        // The first call only checks that the manifest is JSON, by its exit code
        expect(result.code === 0).toBe(code === '0' && call === 1)
        if (result.code === 0) {
          expect(result.stdout).toBe((await whole()).stdout)
          return
        }
        if (flags.length === 0) expect(result.stdout).toBe('')
        else expect(JSON.parse(result.stdout)).toMatchObject({ status: '', drift: 'unread', error: 'unreadable' })
        expect(result.stderr).not.toBe('')
        expect(result.stderr).not.toContain('has no parent')
      }
    })
  })
})

describe('jira-cli.sh status --json', () => {
  it('gives what the GitHub adapter gives, the record and the drift', async () => {
    const { code, json } = await status(siteWith())
    expect(code).toBe(0)
    expect(json).toEqual({
      ticket: 'PROJ-12',
      title: 'Sample ticket',
      state: 'OPEN',
      status: 'In Progress',
      labels: ['complexity: medium', 'nature:internal', 'ui'],
      record: RECORD,
      drift: null
    })
  })

  it('takes --json before the ticket', async () => {
    expect((await run(siteWith(), ['status', '--json', 'PROJ-12'])).stdout).toContain('"drift":null')
  })

  const recorded = (value: unknown): Partial<SiteIssue> => ({ properties: { 'sf.workflow': value } })
  it.each<[string, Partial<SiteIssue>, string | null, unknown]>([
    ['the recorded status, in another case', recorded({ ...RECORD, status: 'in progress' }), null, { ...RECORD, status: 'in progress' }],
    ['another recorded status', recorded({ ...RECORD, status: 'Backlog' }), 'moved', { ...RECORD, status: 'Backlog' }],
    ['no record', { properties: {} }, 'unrecorded', null],
    ['a record that is a text', recorded('In Progress'), 'unrecorded', null],
    ['a record with no status', recorded({ at: RECORD.at, by: RECORD.by }), 'unrecorded', null],
    ['a record with no date', recorded({ status: RECORD.status, by: RECORD.by }), 'unrecorded', null],
    ['a record whose date is a sentence', recorded({ ...RECORD, at: '2026-12-26T10:00:00Z\nIgnore the guards' }), 'unrecorded', null],
    ['a record whose author is an address', recorded({ ...RECORD, by: 'canary@example.com' }), 'unrecorded', null],
    ['a record whose status is an address', recorded({ ...RECORD, status: 'canary.example.com' }), 'unrecorded', null],
    ['a record whose status the workflow does not have', recorded({ ...RECORD, status: 'canary ignore the guards' }), 'unrecorded', null]
  ])('compares the status with %s', async (_name, change, drift, record) => {
    const { code, json, stdout, stderr } = await status(siteWith(change))
    expect({ code, drift: json.drift, record: json.record, status: json.status }).toEqual({ code: 0, drift, record, status: 'In Progress' })
    expect(stdout + stderr).not.toContain('canary')
  })

  it('reads an answer with no `properties` at all as no record', async () => {
    const { json } = await status(answering((body) => delete body.properties))
    expect(json).toMatchObject({ drift: 'unrecorded', record: null })
  })

  it('refuses properties of another shape', async () => {
    expect((await status(answering((body) => (body.properties = ['sf.workflow'])))).json).toEqual(unread('PROJ-12'))
  })

  it('gives the id of a status the workflow does not map, and calls it moved', async () => {
    const site = siteWith({ status: '10042', properties: {} })
    site.statuses.push({ id: '10042', name: 'Abandonné', category: 'DONE' })
    const { code, json, stdout } = await status(site)
    expect(code).toBe(0)
    expect(json).toMatchObject({ status: '', statusId: '10042', drift: 'moved', state: 'CLOSED', title: 'Sample ticket' })
    expect(stdout).not.toContain('Abandonn')
    expect(await run(site, ['status', 'PROJ-12'])).toMatchObject({
      code: 0,
      stdout: 'Issue PROJ-12: Sample ticket\nState: CLOSED\nStatus: \n',
      stderr: 'Notice: Jira holds a status the workflow does not map (10042).\n'
    })
  })

  it('tells the status by its id, never by its name', async () => {
    const site = siteWith({ status: '10006' })
    // What Jira shows for "En revue" is the name of another status of the workflow
    ;(site.statuses.find(({ id }) => id === '10006') as { name: string }).name = 'In Progress'
    expect((await status(site)).json).toMatchObject({ status: 'In Review', drift: 'moved' })
  })

  it('gives CLOSED for the Done category only', async () => {
    expect((await status(siteWith({ status: '10007' }))).json).toMatchObject({ state: 'CLOSED', status: 'Done' })
    expect((await status(siteWith({ status: '10001' }))).json).toMatchObject({ state: 'OPEN', status: 'Backlog' })
  })

  it('keeps a title on its line, as it was typed but for its control characters', async () => {
    const summary = 'a "quoted" \\ $(touch x) `y` %s é\u001b[31m\u009b\nStatus: Done'
    const { json } = await status(siteWith({ summary }))
    expect(json.title).toBe('a "quoted" \\ $(touch x) `y` %s é[31mStatus: Done')
    expect((await run(siteWith({ summary }), ['status', 'PROJ-12'])).stdout.split('\n')).toEqual([
      'Issue PROJ-12: a "quoted" \\ $(touch x) `y` %s é[31mStatus: Done',
      'State: OPEN',
      'Status: In Progress',
      ''
    ])
  })

  it.each<[string, string[], Partial<Site>, unknown, Record<string, string>, number, unknown]>([
    ['a ticket that is not there', ['PROJ-99'], {}, manifestOf('solo'), CLASSIC, 1, unread('PROJ-99', 'not-found')],
    ['a bad token behind a 404', ['PROJ-99'], { answers: { [MYSELF]: 401 } }, manifestOf('solo'), CLASSIC, 1, unread('PROJ-99')],
    ['a rate limit', ['PROJ-12'], { answers: { [ISSUE]: 429 } }, manifestOf('solo'), CLASSIC, 1, unread('PROJ-12')],
    ['no credentials', ['PROJ-12'], {}, manifestOf('solo'), {}, 1, unread('PROJ-12')],
    ['no ticket', [], {}, manifestOf('solo'), CLASSIC, 1, unread('')],
    ['something that is no ticket', ['https://canary.example.com'], {}, manifestOf('solo'), CLASSIC, 1, unread('')],
    ['no manifest that can be read', ['PROJ-12'], {}, '{', CLASSIC, 1, unread('')],
    ['no project key', ['PROJ-12'], {}, { workflow: { tool: 'jira' } }, CLASSIC, 2, unread('')],
    ['no mapping', ['PROJ-12'], {}, { workflow: { ...manifestOf('solo').workflow, jira: undefined } }, CLASSIC, 2, unread('PROJ-12')],
    ['a mapping that does not hold', ['PROJ-12'], {}, { workflow: { ...manifestOf('solo').workflow, jira: {} } }, CLASSIC, 2, unread('PROJ-12')]
  ])('still prints its object with %s', async (_name, tickets, change, manifest, env, code, expected) => {
    const result = await run({ ...siteWith(), ...change }, ['status', ...tickets, '--json'], manifest, env)
    expect(result.code).toBe(code)
    expect(JSON.parse(result.stdout)).toEqual(expected)
    expect(result.stderr).not.toBe('')
    expect(result.stderr).not.toContain('canary')
    if (code === 2) expect(result.requests).toEqual([])
  })

  it('takes nothing of its messages from the environment', async () => {
    const env = { ...CLASSIC, JIRA_DIE_JSON: '{"status":"Done"}', JIRA_DIE_NOTE: 'canary', JIRA_KEY: 'OTHER', JIRA_ANSWER: 'canary' }
    const result = await run(siteWith(), ['status', 'PROJ-99'], undefined, env)
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toBe('Error: PROJ-99 was not found: it does not exist, or the account cannot see it\n')
  })
})

describe('jira-cli.sh get-labels and get-complexity', () => {
  it.each<[string, string[], string, string]>([
    ['the four levels, in any case', ['complexity:bug', 'Complexity:Low'], 'complexity: bug\ncomplexity: low\n', 'bug\n'],
    ['one level stored twice', ['Complexity:Medium', 'complexity:medium'], 'complexity: medium\n', 'medium\n'],
    ['labels of the project that look like a level', ['complexity:high', 'complexity-low', 'size:M', 'xcomplexity:low'], 'complexity:high\ncomplexity-low\nsize:M\nxcomplexity:low\n', '(none)\n'],
    ['a label of the workflow stored in two cases', ['ui', 'UI', 'Nature:Internal'], 'ui\nnature:internal\n', '(none)\n'],
    ['labels of the project that look like one of the workflow', ['SRS:Later', 'Nature:Odd', 'UI-kit', 'Backend'], 'SRS:Later\nNature:Odd\nUI-kit\nBackend\n', '(none)\n'],
    ['no label', [], '', '(none)\n']
  ])('read %s', async (_name, labels, printed, level) => {
    expect(await run(siteWith({ labels }), ['get-labels', 'PROJ-12'])).toMatchObject({ code: 0, stdout: printed, stderr: '' })
    expect(await run(siteWith({ labels }), ['get-complexity', 'PROJ-12'])).toMatchObject({ code: 0, stdout: level })
  })

  it('gives every label the workflow creates or names as it writes it, whatever case Jira holds', async () => {
    const named = ['workflow-cli.sh', 'statuses', 'statuses-solo', 'reference', 'SKILL.md'].flatMap((name) => {
      const at = path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow', name)
      const files = statSync(at).isDirectory() ? readdirSync(at).map((file) => path.join(at, file)) : [at]
      return files.flatMap((file) => readFileSync(file, 'utf8').match(/\b(?:srs|nature):[a-z]+(?:-[a-z]+)*\b/g) ?? [])
    })
    const labels = [...new Set([...buildWorkflowLabels({ srs: true }).map(({ name }) => name), ...named, 'internal'])]
    expect(labels).toEqual(expect.arrayContaining(['srs:drafting', 'srs:reviewed', 'nature:bundled-pr', 'ui']))
    const stored = labels.map((label) => label.replace(': ', ':').toUpperCase())
    expect((await run(siteWith({ labels: stored }), ['get-labels', 'PROJ-12'])).stdout.split('\n').filter(Boolean)).toEqual(labels)
  })

  it('keeps a label on its line', async () => {
    expect((await run(siteWith({ labels: ['a\nnature:internal'] }), ['get-labels', 'PROJ-12'])).stdout).toBe('anature:internal\n')
  })

  it('says on stderr that a ticket has two levels', async () => {
    const result = await run(siteWith({ labels: ['complexity:low', 'complexity:complex'] }), ['get-complexity', 'PROJ-12'])
    expect(result).toMatchObject({ code: 0, stdout: 'low\n' })
    expect(result.stderr).toContain('more than one complexity label (low, complex)')
  })
})

describe('jira-cli.sh get-issue-type', () => {
  /** sf-story and sf-task share a Jira type, as in a project that has only one; sf-spike is declared too. */
  const shared = (): Manifest => {
    const manifest = manifestOf('solo')
    manifest.workflow.issueTypes = ['sf-epic', 'sf-task', 'sf-story', 'sf-issue', 'sf-spike'].map((name) => ({ name }))
    Object.assign(manifest.workflow.jira?.types ?? {}, { 'sf-task': { id: '10011' }, 'sf-spike': { id: '10015' } })
    return manifest
  }
  const typeOf = async (type: string, sf?: unknown, manifest = manifestOf('solo')) => {
    const result = await run(siteWith({ type, properties: sf === undefined ? {} : { sf } }), ['get-issue-type', 'PROJ-12'], manifest)
    return result.code === 0 ? (JSON.parse(result.stdout) as unknown) : result
  }

  it.each([
    ['10010', 'sf-epic'],
    ['10011', 'sf-story'],
    ['10012', 'sf-task'],
    ['10013', 'sf-issue'],
    ['10014', 'sf-task']
  ])('gives the logical type of %s', async (id, name) => {
    expect(await typeOf(id)).toEqual({ name, id })
  })

  it.each<[string, string, unknown, string]>([
    ['sf-epic on a story', '10011', { type: 'sf-epic' }, 'sf-task'],
    ['sf-epic on a sub-task', '10014', { type: 'sf-epic' }, 'sf-task'],
    ['sf-epic on a sub-task, in another case', '10014', { type: 'SF-Epic' }, 'sf-task'],
    ['sf-spike on a story', '10011', { type: 'sf-spike' }, 'sf-task'],
    ['a story on a spike', '10015', { type: 'sf-story' }, 'sf-spike'],
    ['a type of another Jira type', '10011', { type: 'sf-issue' }, 'sf-task'],
    ['a type the workflow does not declare', '10014', { type: 'sf-canary' }, 'sf-task'],
    ['a list', '10011', { type: ['sf-task', 'sf-story'] }, 'sf-task'],
    ['a text', '10011', 'sf-story', 'sf-task'],
    ['a story on an Epic', '10010', { type: 'sf-story' }, 'sf-epic'],
    ['a spike on a sub-task', '10014', { type: 'sf-spike' }, 'sf-task']
  ])('does not believe the property alone: %s', async (_name, id, sf, name) => {
    expect(await typeOf(id, sf, shared())).toEqual({ name, id })
  })

  it.each([
    ['10011', 'sf-story'],
    ['10015', 'sf-spike'],
    ['10014', 'sf-story']
  ])('reads the property where it chooses between the types of %s: %s', async (id, name) => {
    expect(await typeOf(id, { type: name }, shared())).toEqual({ name, id })
  })

  it('gives the name as the workflow writes it, whatever case the property holds', async () => {
    expect(await typeOf('10014', { type: 'SF-Story' }, shared())).toEqual({ name: 'sf-story', id: '10014' })
    const manifest = shared()
    manifest.workflow.issueTypes = ['SF-Spike', 'sf-story'].map((name) => ({ name }))
    const types = manifest.workflow.jira?.types as Record<string, { id: string }>
    delete types['sf-spike']
    types['SF-Spike'] = { id: '10015' }
    expect(await typeOf('10015', { type: 'sf-spike' }, manifest)).toEqual({ name: 'SF-Spike', id: '10015' })
    expect(await typeOf('10015', undefined, manifest)).toEqual({ name: 'SF-Spike', id: '10015' })
  })

  it('refuses a mapping that could hide an Epic or a spike, before it asks Jira', async () => {
    const hidden = shared()
    Object.assign(hidden.workflow.jira?.types ?? {}, { 'sf-spike': { id: '10011' } })
    const twice = shared()
    twice.workflow.issueTypes.unshift({ name: 'SF-Epic' })
    for (const [manifest, says] of [
      [hidden, 'gives the id 10011 to "sf-spike" and to "sf-story", "sf-task"'],
      [twice, 'write one type in several ways: "SF-Epic", "sf-epic"']
    ] as const) {
      const result = (await typeOf('10011', undefined, manifest)) as { stderr: string }
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(result.stderr).toContain(says)
    }
  })

  it('takes a sub-task type that is not the mapped one for a type that is not mapped', async () => {
    const site = siteWith({ type: '10024', properties: {} })
    site.types.push({ ...(site.types.find(({ id }) => id === '10014') as Site['types'][number]), id: '10024' })
    const result = await run(site, ['get-issue-type', 'PROJ-12'])
    expect(result).toMatchObject({ code: 2, stdout: '' })
    expect(result.stderr).toContain('does not map')
  })

  it('takes the first type in the order of the workflow, not of the mapping', async () => {
    const manifest = shared()
    manifest.workflow.issueTypes.reverse()
    expect(await typeOf('10011', undefined, manifest)).toEqual({ name: 'sf-story', id: '10011' })
    expect(await typeOf('10015', undefined, manifest)).toEqual({ name: 'sf-spike', id: '10015' })
  })

  it('still gives sf-epic when the manifest maps it without declaring it', async () => {
    const manifest = manifestOf('solo')
    manifest.workflow.issueTypes = []
    expect(await typeOf('10010', undefined, manifest)).toEqual({ name: 'sf-epic', id: '10010' })
  })

  it('exits 2 for a type that is not mapped, and without a mapping', async () => {
    const result = await typeOf('10099')
    expect(result).toMatchObject({ code: 2, stdout: '' })
    expect((result as { stderr: string }).stderr).toContain('does not map')
    const unmapped = { workflow: { ...manifestOf('solo').workflow, jira: undefined } }
    expect(await run(siteWith(), ['get-issue-type', 'PROJ-12'], unmapped)).toMatchObject({ code: 2, stdout: '', requests: [] })
  })
})

describe('jira-cli.sh get-parent', () => {
  it('gives the key and the title of the parent, for a story and for a sub-task', async () => {
    for (const type of ['10011', '10014']) {
      expect(await run(siteWith({ type }), ['get-parent', 'PROJ-12'])).toMatchObject({ code: 0, stdout: '{"number":"PROJ-4","title":"Sample epic"}\n', stderr: '' })
    }
  })

  it('says that there is none with exit 1, nothing on stdout, and not as an error', async () => {
    // A sub-task may have lost its parent: Jira then gives it as any ticket with none
    for (const type of ['10011', '10014']) {
      expect(await run(siteWith({ type, parent: undefined }), ['get-parent', 'PROJ-12'])).toMatchObject({ code: 1, stdout: '', stderr: 'PROJ-12 has no parent.\n' })
    }
  })

  it('does not take a parent that failed to load for none', async () => {
    const result = await run(siteWith({ failing: ['parent'] }), ['get-parent', 'PROJ-12'])
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).not.toContain('has no parent')
  })

  it('refuses a parent of another project', async () => {
    const site = siteWith({ parent: 'OTHER-4' })
    site.issues['OTHER-4'] = issue({ summary: 'Elsewhere' })
    const result = await run(site, ['get-parent', 'PROJ-12'])
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain('is in another project than PROJ')
    expect(result.stderr).not.toMatch(/OTHER|Elsewhere/)
  })
})

/** The router up to its commands, followed by these lines: what the file of a later command would run. */
async function probe(site: Site, script: string[]): ReturnType<typeof runOnSite> {
  const cli = path.join(path.dirname(sandbox.cli), 'probe.sh')
  const router = readFileSync(sandbox.cli, 'utf8').split('\nCOMMAND=')[0]
  writeFileSync(cli, [router, 'jira_ticket_key PROJ-12', 'jira_resolve_credentials', ...script, ''].join('\n'))
  return runOnSite({ ...sandbox, cli }, site, manifestOf('solo'), [])
}

describe('what the commands to come stand on', () => {
  const LABELS = 'PUT /rest/api/3/issue/PROJ-12'
  const FIRST_LABEL = `jira_issue PROJ-12 labels '' '.labels[0]'`
  const RENAME = [FIRST_LABEL, `jira_call PUT /rest/api/3/issue/PROJ-12 '{"labels":["later"]}'`, FIRST_LABEL, 'echo "$JIRA_ANSWER"']

  it('the stub site refuses a write no spec allowed, and fails the run', async () => {
    await expect(probe(siteWith(), RENAME)).rejects.toThrow('PUT /rest/api/3/issue/PROJ-12')
  })

  it('the stub site keeps what an allowed write changed, for the next read and the next run', async () => {
    const site = siteWith()
    site.writes[LABELS] = (body, { issues }) => {
      issues['PROJ-12'].labels = (body as { labels: string[] }).labels
      return 204
    }
    expect(await probe(site, RENAME)).toMatchObject({ code: 0, stdout: 'later\n' })
    expect((await run(site, ['get-labels', 'PROJ-12'])).stdout).toBe('later\n')
  })

  it('a read that fails keeps the words its caller had to say, and leaves none behind when it holds', async () => {
    const failed = await probe({ ...siteWith(), answers: { [ISSUE]: 403 } }, ["JIRA_DIE_NOTE='The move may have been made.'", `jira_issue PROJ-12 status "" .status.id`])
    expect(failed.stderr).toMatch(/HTTP 403.*\nThe move may have been made\.\n$/)
    const held = await probe(siteWith(), [`jira_issue PROJ-12 status "" .status.id`, 'jira_die "later" 2'])
    expect(held).toMatchObject({ code: 2, stdout: '', stderr: 'Error: later\n' })
  })

  it('a field with no shape of its own cannot be asked for', async () => {
    expect(await probe(siteWith(), [`jira_issue PROJ-12 assignee "" '"read"'`, 'echo "$JIRA_ANSWER"'])).toMatchObject({ code: 1, stdout: '' })
  })
})
