import { rmSync, writeFileSync } from 'fs'
import path from 'path'

import {
  buildSandbox,
  CLASSIC,
  type Kind,
  type Manifest,
  manifestOf,
  MOVES,
  type Preset,
  removeSandbox,
  type Run,
  runOnSite,
  type Sandbox,
  SCOPED,
  type Site,
  type SiteAnswer,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

// FR-BRD-003 (#1577) — `jira-cli.sh verify` on a stub project. `runOnSite` checks in every run that nothing was written (AC-3), that no private value and
// no French name came out, and that no body was in an argument, all under `bash -x`.
const CHECKS = [
  'mapping',
  'project',
  'permissions',
  'token-scopes',
  'types',
  'optional-types',
  'workflow-statuses',
  'transitions',
  'initial-status',
  'done-category',
  'transition-rules',
  'required-fields',
  'fix-versions',
  'one-release',
  'release-rights',
  'board-columns'
]
const WORKFLOW_CHECKS = ['workflow-statuses', 'transitions', 'initial-status', 'done-category', 'transition-rules']

interface Check {
  name: string
  status: string
  reason?: string
  details: string[]
  blockedBy?: string[]
  remediation?: string
}
interface Report {
  verifyVersion: number
  project: string | null
  kind: string | null
  ok: boolean
  checks: Check[]
  mapping: { statuses: Record<string, unknown>[]; types: Record<string, unknown>[] } | null
}

let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

async function verify(site: Site, manifest: unknown, env?: Record<string, string>): Promise<Run & { report: Report }> {
  const run = await runOnSite(sandbox, site, manifest, ['verify', '--json'], env)
  expect(run.stderr.replace(/^\++ .*\n/gm, '')).toBe('')
  const report = JSON.parse(run.stdout) as Report
  expect(report.checks.map(({ name }) => name)).toEqual(CHECKS)
  expect(report.ok).toBe(report.checks.every(({ status }) => status !== 'fail'))
  expect(run.code).toBe(report.ok ? 0 : 2)
  for (const check of report.checks) {
    expect([check.name, check.reason !== undefined, (check.remediation ?? '') !== '']).toEqual([check.name, check.status !== 'pass', check.status !== 'pass'])
    if (check.reason === 'blocked') expect(check.blockedBy?.length).toBeGreaterThan(0)
  }
  return { ...run, report }
}

/** The checks that are not `pass`, as `status reason`. */
const verdicts = (report: Report): Record<string, string> =>
  Object.fromEntries(report.checks.filter(({ status }) => status !== 'pass').map(({ name, status, reason }) => [name, `${status} ${reason}`]))
const check = (report: Report, name: string): Check => report.checks.find((candidate) => candidate.name === name) as Check
const all = (names: string[], verdict: string): Record<string, string> => Object.fromEntries(names.map((name) => [name, verdict]))

const KINDS: Kind[] = ['team-managed', 'company-managed']
const PRESETS: Preset[] = ['solo', 'team']
const everySite = KINDS.flatMap((kind) => PRESETS.map((preset) => [kind, preset] as const))

describe('a project that carries the workflow', () => {
  it.each(everySite)('%s, %s: every check passes and it exits 0 (AC-1, TC-BRD-010)', async (kind, preset) => {
    const { report, requests, bodies } = await verify(siteOf(kind, preset), manifestOf(preset))

    expect(verdicts(report)).toEqual({})
    expect(report).toMatchObject({ verifyVersion: 1, project: 'PROJ', kind })
    expect(report.mapping?.statuses).toHaveLength(preset === 'solo' ? 5 : 7)
    expect(report.mapping?.statuses[0]).toEqual({ logical: 'Backlog', id: '10001', name: 'Wishes', category: 'TODO' })
    expect(report.mapping?.types).toContainEqual({ logical: 'sf-epic', id: '10010', level: 1 })
    expect(report.mapping?.types).toContainEqual({ logical: 'subtaskType', id: '10014', level: -1 })
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual(['POST /rest/api/3/search/jql', 'POST /rest/api/3/workflows/preview'])
    expect(requests.some((request) => request.endsWith('/features'))).toBe(kind === 'team-managed')
    expect(bodies.map((body) => JSON.parse(JSON.parse(body) as string) as unknown)).toEqual([
      { jql: 'project = "PROJ" AND fixVersion is not EMPTY AND statusCategory != Done ORDER BY key', fields: ['status', 'fixVersions'], maxResults: 100 },
      { projectId: '10100', issueTypeIds: ['10010', '10011', '10012', '10013', '10014'] }
    ])
  })

  it('warns that the write scope of a scoped token cannot be read, and still exits 0', async () => {
    const { report } = await verify(siteOf('team-managed', 'solo'), manifestOf('solo'), SCOPED)
    expect(verdicts(report)).toEqual({ 'token-scopes': 'warn unreadable' })
    expect(check(report, 'token-scopes').remediation).toContain('write:jira-work')
  })

  it('takes several non-Epic types on one issue type, read once (AC-6, TC-BRD-014)', async () => {
    const manifest = manifestOf('solo')
    Object.assign(manifest.workflow.jira!.types, { 'sf-task': { id: '10011' }, 'sf-issue': { id: '10011' } })
    const { report, requests } = await verify(siteOf('company-managed', 'solo'), manifest)
    expect(verdicts(report)).toEqual({})
    expect(requests.filter((request) => request.includes('/createmeta/'))).toHaveLength(3)
  })

  it('takes the statuses of the manifest in another case', async () => {
    const manifest = manifestOf('solo')
    manifest.workflow.statuses = ['Backlog', 'In progress', 'AI testing', 'In review', 'Done'].map((name) => ({ name }))
    const site = siteOf('company-managed', 'solo')
    site.workflows.main.transitions = site.workflows.main.transitions.filter(({ to }) => to !== '10003')
    const { report } = await verify(site, manifest)
    expect(check(report, 'transitions').details).toContain('AI testing -> In progress: no transition from "Checking" (10004) to "Doing" (10003) for sf-epic, sf-issue, sf-story, sf-task, subtaskType')
  })
})

type Row = [name: string, change: (site: Site, manifest: Manifest) => void, expected: Record<string, string>, says?: string[], kind?: Kind]

const status = (site: Site, id: string) => site.statuses.find((candidate) => candidate.id === id)!
const type = (site: Site, id: string) => site.types.find((candidate) => candidate.id === id)!
const dropField = (site: Site, id: string, fieldId: string): void => {
  type(site, id).fields = type(site, id).fields.filter((field) => field.fieldId !== fieldId)
}
/** Gives one type a workflow of its own, to change without the others. */
const ownWorkflow = (site: Site, id: string) => {
  type(site, id).workflow = 'own'
  return (site.workflows.own = JSON.parse(JSON.stringify(site.workflows.main)) as Site['workflows'][string])
}
const block = (manifest: Manifest) => manifest.workflow.jira!
/** They only warn, and need no mapping. */
const RELEASE_CHECKS = ['one-release', 'release-rights']
const AFTER_MAPPING = CHECKS.filter((name) => !['mapping', 'project', 'permissions', 'token-scopes', ...RELEASE_CHECKS, 'board-columns'].includes(name))
const AFTER_PROJECT = CHECKS.filter((name) => !['mapping', 'project', 'token-scopes', 'optional-types', ...RELEASE_CHECKS, 'board-columns'].includes(name))
const NO_PROJECT = { ...all(AFTER_PROJECT, 'fail blocked'), ...all([...RELEASE_CHECKS, 'board-columns'], 'warn blocked') }

const ROWS: Row[] = [
  [
    'no mapping',
    (_site, manifest) => delete manifest.workflow.jira,
    { mapping: 'fail missing', ...all(AFTER_MAPPING, 'fail blocked'), 'board-columns': 'warn blocked' },
    ['Run `sf workflow use <template>`.']
  ],
  [
    'a mapping that does not hold',
    (_site, manifest) => (block(manifest).statuses.Done.id = '10001'),
    { mapping: 'fail invalid', ...all(AFTER_MAPPING, 'fail blocked'), 'board-columns': 'warn blocked' },
    ['gives the id 10001 to "Backlog", "Done"']
  ],
  [
    'no project key',
    (_site, manifest) => delete manifest.workflow.ticketKey,
    { mapping: 'fail invalid', project: 'fail blocked', ...NO_PROJECT },
    ['holds no Jira project key\nRun `sf workflow set-ticket-key <KEY>`.']
  ],
  ['a key that is a path', (_site, manifest) => (manifest.workflow.ticketKey!.projectKey = 'PROJ/../../myself'), { mapping: 'fail invalid', project: 'fail blocked', ...NO_PROJECT }],
  ['an archived project', (site) => (site.archived = true), { project: 'fail wrong', 'one-release': 'warn blocked' }, ['is archived']],
  ...['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS'].map(
    (name): Row => [
      `no ${name}`,
      (site) => (site.permissions[name] = false),
      // An account that cannot browse is given no ticket: an empty answer proves nothing
      { permissions: 'fail missing', ...(name === 'BROWSE_PROJECTS' ? { 'one-release': 'warn blocked' } : {}) },
      [`Give the account of the token: ${name} on PROJ.`]
    ]
  ),
  [
    'neither ADMINISTER_PROJECTS nor ADMINISTER',
    (site) => (site.permissions.ADMINISTER_PROJECTS = false),
    { 'release-rights': 'warn missing' },
    ['the account administers neither the project nor the site, so it cannot create a version, link the SRS page of one or acknowledge its open work', 'the Administer projects permission on PROJ']
  ],
  ['the Epic type at level 0', (site) => (type(site, '10010').level = 0), { types: 'fail wrong' }, ['sf-epic is mapped to the issue type 10010, at level 0 and not 1']],
  ['the sub-task type at level 0', (site) => (dropField(site, '10014', 'parent'), (type(site, '10014').level = 0)), { types: 'fail wrong' }, ['subtaskType']],
  ['a story at level 1', (site) => (type(site, '10011').level = 1), { types: 'fail wrong' }, ['Map sf-story to one of 10012, 10013.']],
  [
    'a type the project does not have',
    (_site, manifest) => (block(manifest).types['sf-story'].id = '10099'),
    { types: 'fail missing', ...all([...WORKFLOW_CHECKS, 'required-fields', 'fix-versions'], 'fail blocked') },
    ['sf-story is mapped to the issue type 10099, which the project does not have']
  ],
  ['a declared type with no entry (AC-5)', (_site, manifest) => manifest.workflow.issueTypes.push({ name: 'sf-spike' }), { 'optional-types': 'warn missing' }, ['"sf-spike" has no Jira issue type']],
  [
    'a status out of the workflow of the sub-task type',
    (site) => {
      const own = ownWorkflow(site, '10014')
      own.statuses = own.statuses.filter((id) => id !== '10004')
      own.transitions = own.transitions.filter(({ to }) => to !== '10004')
    },
    { 'workflow-statuses': 'fail missing', transitions: 'fail blocked' },
    ['AI Testing: "Checking" (10004) is not in the workflow of subtaskType']
  ],
  [
    'a status the project does not have at all',
    (_site, manifest) => (block(manifest).statuses['AI Testing'].id = '10098'),
    { 'workflow-statuses': 'fail missing', transitions: 'fail blocked', 'done-category': 'fail blocked', 'board-columns': 'warn missing' },
    ['Add 10098 to the workflow of sf-epic, sf-issue, sf-story, sf-task, subtaskType']
  ],
  [
    'a transition from another status only (break 3)',
    (site) => {
      const review = site.workflows.main.transitions.find(({ to }) => to === '10006')!
      review.from = ['10001']
    },
    { transitions: 'fail missing' },
    ['AI Testing -> In Review: no transition from "Checking" (10004) to "Reading" (10006)'],
    'company-managed'
  ],
  [
    'a move missing for the sub-task type alone',
    (site) => {
      const own = ownWorkflow(site, '10014')
      own.transitions = own.transitions.filter(({ to, type: kind }) => kind === 'INITIAL' || to !== '10007')
    },
    { transitions: 'fail missing' },
    ['In the workflow of subtaskType, add a transition to "Closed" (10007) from "Reading" (10006), or from any status.']
  ],
  [
    'another start status for one type',
    (site) => (ownWorkflow(site, '10010').transitions[0].to = '10003'),
    { 'initial-status': 'fail wrong' },
    ['new sf-epic start in "Doing" (10003), and Backlog is mapped to "Wishes" (10001)', 'Map Backlog to "Doing" (10003)']
  ],
  ['no start status', (site) => site.workflows.main.transitions.shift(), { 'initial-status': 'fail unreadable' }],
  ['a last status out of the Done category', (site) => (status(site, '10007').category = 'IN_PROGRESS'), { 'done-category': 'fail wrong' }, ['Map Done to a status of the Done category.']],
  ['a middle status in the Done category', (site) => (status(site, '10006').category = 'DONE'), { 'done-category': 'fail wrong' }, ['Map In Review to a status outside the Done category.']],
  [
    'a validator on a move',
    (site) => (site.workflows.main.transitions.find(({ to }) => to === '10004')!.validators = [{ ruleKey: 'x' }]),
    { 'transition-rules': 'warn wrong' },
    ['In Progress -> AI Testing: the transition has a condition']
  ],
  [
    'a nested condition on a move',
    (site) => (site.workflows.main.transitions.find(({ to }) => to === '10004')!.conditions = { operation: 'ALL', conditions: [], conditionGroups: [{ conditions: [{ ruleKey: 'x' }] }] }),
    { 'transition-rules': 'warn wrong' }
  ],
  ['a screen on a move', (site) => (site.workflows.main.transitions.find(({ to }) => to === '10004')!.transitionScreen = { ruleKey: 'x' }), { 'transition-rules': 'warn wrong' }],
  [
    'a required field with no default',
    (site) => type(site, '10012').fields.push({ fieldId: 'customfield_10042', required: true, hasDefaultValue: false }),
    { 'required-fields': 'fail wrong' },
    ['Make customfield_10042 optional for sf-task, or give it a default value.']
  ],
  [
    'a required parent on a type that is no sub-task',
    (site) => (type(site, '10011').fields.find(({ fieldId }) => fieldId === 'parent')!.required = true),
    { 'required-fields': 'fail wrong' },
    ['parent is required for sf-story']
  ],
  ['required labels, which are not always sent', (site) => (type(site, '10011').fields.find(({ fieldId }) => fieldId === 'labels')!.required = true), { 'required-fields': 'fail wrong' }],
  ['no labels on a screen', (site) => dropField(site, '10010', 'labels'), { 'required-fields': 'warn missing' }, ['labels is not on the create screen of sf-epic']],
  [
    'no fixVersions, with a milestone',
    (site) => dropField(site, '10011', 'fixVersions'),
    { 'fix-versions': 'fail missing' },
    ['Add Fix versions to the create screen of sf-story.'],
    'company-managed'
  ],
  ['no fixVersions, with archived milestones only', (site) => (dropField(site, '10011', 'fixVersions'), (site.versions[0].archived = true)), { 'fix-versions': 'warn missing' }, [], 'company-managed'],
  [
    'no fixVersions for the sub-task type alone, with a milestone',
    (site) => dropField(site, '10014', 'fixVersions'),
    { 'fix-versions': 'warn missing' },
    ['not on the create screen of subtaskType, so a sub-task cannot be created in the release of its parent', 'Add Fix versions to the create screen of subtaskType.'],
    'company-managed'
  ],
  ['no fixVersions for the Epic type', (site) => dropField(site, '10010', 'fixVersions'), {}, [], 'company-managed'],
  ['Releases off, with a milestone', (site) => (site.releases = 'DISABLED'), { 'fix-versions': 'fail missing' }, ['Turn on Releases in the features of the project.'], 'team-managed'],
  [
    'Releases in a state that is neither on nor off',
    (site) => (site.releases = 'COMING_SOON'),
    { 'fix-versions': 'fail missing' },
    ['Turn on Releases in the features of the project.'],
    'team-managed'
  ],
  [
    'a second start status that is not the first one',
    (site) => site.workflows.main.transitions.push({ type: 'INITIAL', to: '10003' }),
    { 'initial-status': 'fail wrong' },
    ['start in "Doing" (10003)']
  ],
  [
    'a required field that does not say whether it has a default',
    (site) => type(site, '10012').fields.push({ fieldId: 'customfield_10042', required: true } as (typeof site.types)[number]['fields'][number]),
    { 'required-fields': 'fail wrong' },
    ['customfield_10042 is required for sf-task']
  ],
  ['a status in no column', (site) => (site.boards[0].columns[2] = []), { 'board-columns': 'warn missing' }, ['AI Testing: "Checking" (10004) is in no column of board 7']],
  ['columns out of order', (site) => site.boards[0].columns.reverse(), { 'board-columns': 'warn wrong' }, ['Order the columns as Backlog, In Progress']],
  ['no board', (site) => (site.boards = []), { 'board-columns': 'warn missing' }, ['the project has no board']]
]

describe('one change makes its own check answer, and leaves the others alone (AC-2, TC-BRD-011, TC-BRD-012)', () => {
  // One kind for each row, in turn: the checks do not depend on it, but for the rows that name theirs
  const cases = ROWS.map(([name, change, expected, says, only], index) => [name, only ?? KINDS[index % 2], change, expected, says ?? []] as const)

  it.each(cases)('%s (%s)', async (_name, kind, change, expected, says) => {
    const site = siteOf(kind, 'solo')
    const manifest = manifestOf('solo')
    change(site, manifest)

    const { report } = await verify(site, manifest)

    expect(verdicts(report)).toEqual(expected)
    const said = report.checks.map(({ details, remediation }) => `${details.join('\n')}\n${remediation ?? ''}`).join('\n')
    for (const text of says) expect(said).toContain(text)
  })

  it('names a missing transition by the logical and untranslated names and the ids', async () => {
    const site = siteOf('company-managed', 'team')
    const toAi = site.workflows.main.transitions.find(({ to }) => to === '10004')!
    toAi.from = toAi.from!.filter((id) => id !== '10006')
    const { report } = await verify(site, manifestOf('team'))
    expect(verdicts(report)).toEqual({ transitions: 'fail missing' })
    expect(check(report, 'transitions')).toEqual({
      name: 'transitions',
      status: 'fail',
      reason: 'missing',
      details: ['In Review -> AI Testing: no transition from "Reading" (10006) to "Checking" (10004) for sf-epic, sf-issue, sf-story, sf-task, subtaskType'],
      remediation: 'In the workflow of sf-epic, sf-issue, sf-story, sf-task, subtaskType, add a transition to "Checking" (10004) from "Reading" (10006), or from any status.'
    })
  })

  it.each(PRESETS)('needs each move of the %s workflow', async (preset) => {
    const site = siteOf('company-managed', preset)
    site.workflows.main.transitions = site.workflows.main.transitions.slice(0, 1)
    const { report } = await verify(site, manifestOf(preset))
    expect(
      check(report, 'transitions')
        .details.map((detail) => detail.split(':')[0])
        .sort()
    ).toEqual(MOVES[preset].map(([from, to]) => `${from} -> ${to}`).sort())
  })

  it('does not warn of a rule when another transition of the same move has none', async () => {
    const site = siteOf('company-managed', 'solo')
    site.workflows.main.transitions.push({ type: 'GLOBAL', to: '10004', validators: [{ ruleKey: 'x' }] })
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual({})
  })

  it('does not warn of the rules of a move from a status the workflow does not have', async () => {
    const site = siteOf('company-managed', 'solo')
    const own = ownWorkflow(site, '10014')
    own.statuses = own.statuses.filter((id) => id !== '10004')
    // Any status can go to Doing, with a rule: the workflow of this type has no Checking to come from
    own.transitions = [own.transitions[0], ...own.statuses.map((to): (typeof own.transitions)[number] => ({ type: 'GLOBAL', to, validators: [{ ruleKey: 'x' }] }))]
    const { report } = await verify(site, manifestOf('solo'))
    expect(check(report, 'transition-rules').details.length).toBeGreaterThan(0)
    expect(check(report, 'transition-rules').details.filter((detail) => detail.includes('AI Testing'))).toEqual([])
  })

  describe('which status is Done', () => {
    const ending = (last: string) => {
      const site = siteOf('team-managed', 'solo')
      const manifest = manifestOf('solo')
      site.statuses.push({ id: '10020', name: 'Annulé', rawName: 'Dropped', category: 'DONE' })
      site.workflows.main.statuses.push('10020')
      site.workflows.main.transitions.push({ type: 'GLOBAL', to: '10020' })
      site.boards[0].columns.push(['10020'])
      manifest.workflow.statuses.push({ name: last })
      block(manifest).statuses[last] = { id: '10020' }
      return { site, manifest }
    }

    it('is the one named Done, as the workflow scripts tell it: a status after it may close a ticket, or not', async () => {
      const { site, manifest } = ending('Cancelled')
      expect(verdicts((await verify(site, manifest)).report)).toEqual({})
      status(site, '10020').category = 'IN_PROGRESS'
      expect(verdicts((await verify(site, manifest)).report)).toEqual({})
      status(site, '10007').category = 'IN_PROGRESS'
      expect(check((await verify(site, manifest)).report, 'done-category').details).toEqual(['Done: "Closed" (10007) is not in the Done category'])
    })

    it('is the last one when none has that name', async () => {
      const { site, manifest } = ending('Shipped')
      manifest.workflow.statuses[4].name = 'Merged'
      block(manifest).statuses = Object.fromEntries(Object.entries(block(manifest).statuses).map(([name, entry]) => [name === 'Done' ? 'Merged' : name, entry]))
      expect(check((await verify(site, manifest)).report, 'done-category').details).toEqual(['Merged: "Closed" (10007) is in the Done category'])
    })
  })

  it.each([
    ['a long run of characters', 'canary-0123456789-0123456789-0123456789'],
    ['a token as the project key', 'ATATT3XCANARY']
  ])('does not repeat %s of the manifest', async (_name, secret) => {
    const manifest = manifestOf('solo')
    if (secret.startsWith('ATATT')) manifest.workflow.ticketKey!.projectKey = secret
    else {
      manifest.workflow.statuses[1].name = secret
      block(manifest).statuses = Object.fromEntries(Object.entries(block(manifest).statuses).map(([name, entry]) => [name === 'In Progress' ? secret : name, entry]))
      block(manifest).types[secret] = { id: '10098' }
    }
    const site = siteOf('team-managed', 'solo')
    status(site, '10003').category = 'DONE'
    const run = await verify(site, manifest)
    expect(run.code).toBe(2)
    expect(run.stdout.toLowerCase()).not.toContain('canary')
    expect(run.requests.join('\n').toLowerCase()).not.toContain('canary')
  })

  it('says that an unmapped status of the Done category closes a ticket, and passes', async () => {
    const site = siteOf('team-managed', 'solo')
    site.statuses.push({ id: '10020', name: 'Terminé', rawName: 'Cancelled', category: 'DONE' })
    const { report } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual({})
    expect(check(report, 'done-category').details).toEqual(['"Cancelled" (10020) is in the Done category and is not mapped: a ticket there counts as closed'])
  })

  it.each([
    ['no untranslated name', undefined],
    ['one that looks like an email', 'someone@example.org'],
    ['one with an escape', '\u001b[31mred']
  ])('shows a status by its id when it has %s', async (_name, rawName) => {
    const site = siteOf('team-managed', 'solo')
    Object.assign(status(site, '10007'), { rawName, category: 'TODO' })
    const { report, stdout } = await verify(site, manifestOf('solo'))
    expect(check(report, 'done-category').details).toEqual(['Done: 10007 is not in the Done category'])
    if (rawName) expect(stdout).not.toContain(rawName.replace('\u001b', ''))
  })
})

describe('a fact that cannot be read is never a pass (AC-4)', () => {
  const FACTS: [string, string, Record<string, string>, Kind?][] = [
    ['the project', 'GET /rest/api/3/project/PROJ', { project: 'fail unreadable', ...NO_PROJECT }],
    ['the permissions', 'GET /rest/api/3/mypermissions?projectKey', { permissions: 'fail unreadable', 'one-release': 'warn blocked', 'release-rights': 'warn unreadable' }],
    ['the tickets with a Fix version', 'POST /rest/api/3/search/jql', { 'one-release': 'warn unreadable' }],
    ['the workflows', 'POST /rest/api/3/workflows/preview', all(WORKFLOW_CHECKS, 'fail unreadable')],
    ['the create fields', 'GET /rest/api/3/issue/createmeta/PROJ/issuetypes/10013', { 'required-fields': 'fail unreadable', 'fix-versions': 'fail unreadable' }],
    ['the features', 'GET /rest/api/3/project/PROJ/features', { 'fix-versions': 'fail unreadable' }, 'team-managed'],
    ['the board list', 'GET /rest/agile/1.0/board?', { 'board-columns': 'warn unreadable' }],
    ['the board', 'GET /rest/agile/1.0/board/7/', { 'board-columns': 'warn unreadable' }]
  ]
  const cases = FACTS.flatMap(([name, request, expected, only]) => [401, 403, 404, 500, 200].map((code) => [name, code, request, expected, only ?? 'company-managed'] as const))

  it.each(cases)('%s answered %i', async (_name, code, request, expected, kind) => {
    const site = siteOf(kind, 'solo')
    // A 200 whose body is JSON, and not the promised shape.
    site.answers = { [request]: code === 200 ? { body: { ok: true } } : code }
    const { report } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual(expected)
    const said = report.checks.flatMap(({ reason, details }) => (reason === 'unreadable' ? details : []))
    for (const detail of said) expect(detail).toContain(`(HTTP ${code}`)
  })

  it.each([
    ['neither permission', { ADMINISTER_PROJECTS: false, VIEW_READONLY_WORKFLOW: false }, 401, CLASSIC, 'Ask a project administrator for the View (read-only) workflow permission'],
    ['neither permission, scoped', { ADMINISTER_PROJECTS: false, VIEW_READONLY_WORKFLOW: false }, 404, SCOPED, 'Ask a project administrator for the View (read-only) workflow permission'],
    ['the permission, scoped, 401', { ADMINISTER_PROJECTS: false, VIEW_READONLY_WORKFLOW: true }, 401, SCOPED, 'create one that also has `read:workflow:jira`'],
    ['an administrator, scoped, 403', { ADMINISTER_PROJECTS: true, VIEW_READONLY_WORKFLOW: false }, 403, SCOPED, 'create one that also has `read:workflow:jira`'],
    ['the permission, classic, 403', { ADMINISTER_PROJECTS: false, VIEW_READONLY_WORKFLOW: true }, 403, CLASSIC, 'Check that the account of the token may read it.']
  ])('tells why the workflows could not be read: %s', async (_name, permissions, code, env, remediation) => {
    const site = siteOf('team-managed', 'solo')
    Object.assign(site.permissions, permissions)
    site.answers = { 'POST /rest/api/3/workflows/preview': code }
    const { report } = await verify(site, manifestOf('solo'), env)
    for (const name of WORKFLOW_CHECKS) expect(check(report, name).remediation).toContain(remediation)
  })

  it('refuses a type that Jira left out of its answer', async () => {
    const site = siteOf('team-managed', 'solo')
    type(site, '10013').workflow = 'nowhere'
    const { report } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual(all(WORKFLOW_CHECKS, 'fail unreadable'))
    expect(check(report, 'transitions').details).toEqual(['Jira gave no workflow for sf-issue'])
  })

  it.each([
    ['a status with an unknown category', (site: Site) => (status(site, '10003').category = 'UNDEFINED')],
    ['a transition to a status that is not in the answer', (site: Site) => (site.workflows.main.transitions[1].to = '999')]
  ])('refuses %s', async (_name, change) => {
    const site = siteOf('team-managed', 'solo')
    change(site)
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual(all(WORKFLOW_CHECKS, 'fail unreadable'))
  })

  it('reads every page of a create screen: the required field is the last of 60', async () => {
    const site = siteOf('company-managed', 'solo')
    site.pageSize = 50
    const { fields } = type(site, '10011')
    while (fields.length < 59) fields.push({ fieldId: `customfield_${20000 + fields.length}`, required: false, hasDefaultValue: false })
    fields.push({ fieldId: 'customfield_30000', required: true, hasDefaultValue: false })
    const { report, requests } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual({ 'required-fields': 'fail wrong' })
    expect(check(report, 'required-fields').details[0]).toContain('customfield_30000 is required for sf-story')
    expect(requests).toContain('GET /rest/api/3/issue/createmeta/PROJ/issuetypes/10011?startAt=50&maxResults=200')
  })

  it('stops on a page that gives nothing before the end, and calls it unreadable', async () => {
    const site = siteOf('company-managed', 'solo')
    site.answers = { 'GET /rest/api/3/issue/createmeta/PROJ/issuetypes/10011': { body: { startAt: 0, total: 60, fields: [] } } }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual({ 'required-fields': 'fail unreadable', 'fix-versions': 'fail unreadable' })
  })

  const UNREAD_FIELDS = { 'required-fields': 'fail unreadable', 'fix-versions': 'fail unreadable' }
  const SCREEN = 'GET /rest/api/3/issue/createmeta/PROJ/issuetypes/10011'
  const fieldsOf = (site: Site) => type(site, '10011').fields

  it.each([
    ['lowers its total', () => ({ startAt: 5, total: 5, fields: [] })],
    ['repeats the first one', (site: Site) => ({ startAt: 0, total: 9, fields: fieldsOf(site).slice(0, 5) })],
    ['does not say which one it is', (site: Site) => ({ total: 9, fields: fieldsOf(site).slice(5) })],
    ['has a field with no `required`', () => ({ startAt: 5, total: 9, fields: Array(4).fill({ fieldId: 'x', hasDefaultValue: false }) })],
    ['is refused', () => undefined]
  ])('refuses a second page that %s: its required field would be lost', async (_name, second) => {
    const site = siteOf('company-managed', 'solo')
    site.pageSize = 5
    fieldsOf(site).push({ fieldId: 'customfield_30000', required: true, hasDefaultValue: false })
    const body = second(site)
    site.answers = { [`${SCREEN}?startAt=5`]: body ? { body } : 404 }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual(UNREAD_FIELDS)
  })

  it.each(KINDS)('refuses create screens with no summary, and no open version changes that (%s)', async (kind) => {
    const site = siteOf(kind, 'solo')
    site.versions = []
    site.types.forEach((entry) => (entry.fields = []))
    const { report } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual(UNREAD_FIELDS)
    expect(check(report, 'required-fields').details).toEqual(['Jira gave no create screen with a summary for sf-epic, sf-issue, sf-story, sf-task, subtaskType'])
  })

  it('refuses a type found in two workflows, and takes the same workflow given twice', async () => {
    const site = siteOf('team-managed', 'solo')
    site.workflows.again = { ...site.workflows.main, types: ['10011'] }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual({})

    site.workflows.again = { statuses: ['10001'], transitions: [{ type: 'INITIAL', to: '10001' }], types: ['10011'] }
    const { report } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual(all(WORKFLOW_CHECKS, 'fail unreadable'))
    expect(check(report, 'transitions').details).toEqual(['Jira gave more than one workflow for sf-story'])
  })

  it('leaves out a workflow of another project', async () => {
    const site = siteOf('team-managed', 'solo')
    site.workflows = { other: { statuses: ['10001'], transitions: [], project: '10999', types: site.types.map(({ id }) => id) }, ...site.workflows }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual({})
  })

  const PROJECT = 'GET /rest/api/3/project/PROJ'
  const project = (change: object) => ({
    id: '10100',
    style: 'classic',
    issueTypes: siteOf('company-managed', 'solo').types.map(({ id, level }) => ({ id, hierarchyLevel: level })),
    versions: [],
    ...change
  })
  it.each([
    ['archived as a text', { archived: 'true' }],
    ['archived as null', { archived: null }],
    ['an unknown style', { style: 'simplified' }]
  ])('refuses a project with %s', async (_name, change) => {
    const site = siteOf('company-managed', 'solo')
    site.answers = { [PROJECT]: { body: project({}) } }
    // The same answer without the change is a project that can be read
    expect(check((await verify(site, manifestOf('solo'))).report, 'project').status).toBe('pass')
    site.answers = { [PROJECT]: { body: project(change) } }
    expect(check((await verify(site, manifestOf('solo'))).report, 'project')).toMatchObject({ status: 'fail', reason: 'unreadable' })
  })

  it('refuses permissions of which one is missing', async () => {
    const site = siteOf('team-managed', 'solo')
    const held = Object.fromEntries(['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'ADD_COMMENTS'].map((name) => [name, { havePermission: true }]))
    site.answers = { 'GET /rest/api/3/mypermissions?projectKey': { body: { permissions: held } } }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual({ permissions: 'fail unreadable', 'one-release': 'warn blocked', 'release-rights': 'warn unreadable' })
  })

  // The right on the project, then on the site: either is enough, and one that is not said is never a no
  it.each<[unknown, unknown, string | undefined]>([
    [true, true, undefined],
    [true, false, undefined],
    [false, true, undefined],
    [false, false, 'warn missing'],
    [true, undefined, undefined],
    [undefined, true, undefined],
    [false, undefined, 'warn unreadable'],
    [undefined, false, 'warn unreadable'],
    ['yes', false, 'warn unreadable']
  ])('administers the project: %j, the site: %j', async (project, whole, verdict) => {
    const site = siteOf('company-managed', 'solo')
    const held = Object.fromEntries(['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS'].map((name) => [name, { havePermission: true }]))
    const right = (name: string, havePermission: unknown) => (havePermission === undefined ? {} : { [name]: { havePermission } })
    site.answers = { 'GET /rest/api/3/mypermissions?projectKey': { body: { permissions: { ...held, ...right('ADMINISTER_PROJECTS', project), ...right('ADMINISTER', whole) } } } }
    expect(verdicts((await verify(site, manifestOf('solo'))).report)).toEqual(verdict ? { 'release-rights': verdict } : {})
  })

  it.each([7.5, -1, 1e30])('only warns of a board whose id is %d', async (id) => {
    const site = siteOf('team-managed', 'solo')
    site.answers = { 'GET /rest/agile/1.0/board?': { body: { values: [{ id }] } } }
    const { report, requests } = await verify(site, manifestOf('solo'))
    expect(verdicts(report)).toEqual({ 'board-columns': 'warn unreadable' })
    expect(requests.filter((request) => request.includes('/configuration'))).toEqual([])
  })
})

describe('the open tickets with several Fix versions (#1580, AC-2)', () => {
  const DOING = '10003'
  const DONE = '10007'
  /** Versions 1 and 2 are live, 8 and 9 archived. */
  const siteWith = (tickets: [versions: string[], status?: string][]): Site => {
    const site = siteOf('company-managed', 'solo')
    site.versions = ['1', '2', '8', '9'].map((id) => ({ id, archived: Number(id) > 2 }))
    tickets.forEach(([fixVersions, at = DOING], index) => {
      site.issues[`PROJ-${index + 1}`] = { summary: `Dummy summary ${index + 1}`, status: at, type: '10011', labels: [], fixVersions, properties: {} }
    })
    return site
  }
  const several = (count: number) => siteWith(Array.from({ length: count }, () => [['1', '2']]))
  const read = async (site: Site) => {
    const { report, requests, stdout, code } = await verify(site, manifestOf('solo'))
    // A warning, whatever it says
    expect(code).toBe(0)
    expect(stdout).not.toMatch(/Dummy summary|v0\.0\./)
    return { found: check(report, 'one-release'), searches: requests.filter((request) => request.endsWith('/search/jql')).length }
  }

  it.each<[string, string[], boolean]>([
    ['none', [], false],
    ['one', ['1'], false],
    ['one archived', ['8'], false],
    ['one, beside archived ones', ['1', '8', '9'], false],
    ['two', ['1', '2'], true],
    ['two, beside an archived one', ['1', '2', '8'], true],
    ['several, all archived', ['8', '9'], true]
  ])('%s', async (_name, versions, pair) => {
    const { found } = await read(siteWith([[versions]]))
    expect(found.status).toBe(pair ? 'warn' : 'pass')
    expect(found.details).toEqual(pair ? ['1 open ticket has several Fix versions: PROJ-1. A command that needs the release of such a ticket refuses it'] : [])
    if (pair) expect(found).toMatchObject({ reason: 'wrong', remediation: expect.stringContaining('leave on each one version that is not archived') })
  })

  it('leaves out a finished ticket, also when the search still gives it', async () => {
    const site = siteWith([[['1', '2'], DONE], [['1', '2']]])
    expect((await read(site)).found.details[0]).toContain('1 open ticket has several Fix versions: PROJ-2.')
    site.onSearch = ({ answer }) => {
      const page = (answer() as { body: { issues: { key: string; fields: { status: unknown } }[] } }).body
      page.issues[0].fields.status = { id: DONE, statusCategory: { key: 'done' } }
      return { body: page }
    }
    expect((await read(site)).found.status).toBe('pass')
  })

  it('names the first 20, in order, and counts the others', async () => {
    const keys = Array.from({ length: 20 }, (_, index) => `PROJ-${index + 1}`).join(', ')
    expect((await read(several(20))).found.details).toEqual([`20 open tickets have several Fix versions: ${keys}. A command that needs the release of such a ticket refuses it`])
    expect((await read(several(23))).found.details).toEqual([`23 open tickets have several Fix versions: ${keys} and 3 more. A command that needs the release of such a ticket refuses it`])
  })

  it('reads the tickets of the pages after the first', async () => {
    const site = siteWith([[['1']], [['1']], [['1', '2']]])
    site.searchPageSize = 2
    expect(await read(site)).toMatchObject({ searches: 2, found: { details: [expect.stringContaining('PROJ-3')] } })
  })

  it('reads 10 pages at most, and then says how many tickets were read, with or without a pair', async () => {
    const CUT = 'not every open ticket that has a Fix version was read: only the first 1,000 were read'
    const site = siteWith(Array.from({ length: 1001 }, (_, index) => [index === 1000 ? ['1', '2'] : ['1']]))
    expect(await read(site)).toMatchObject({ searches: 10, found: { status: 'warn', reason: 'unreadable', details: [CUT] } })
    site.issues['PROJ-7'].fixVersions = ['1', '2']
    expect((await read(site)).found.details).toEqual([expect.stringContaining('1 open ticket has several Fix versions: PROJ-7.'), CUT])

    // Exactly 10 pages is all of them
    const whole = siteWith(Array.from({ length: 19 }, () => [['1']]))
    whole.searchPageSize = 2
    expect(await read(whole)).toMatchObject({ searches: 10, found: { status: 'pass' } })
  })

  it.each<[string, SiteAnswer | 'same']>([
    ['is refused', 400],
    ['is of another shape', { body: { ok: true } }],
    ['holds a ticket without the field', { body: { isLast: true, issues: [{ id: '1', key: 'PROJ-9', fields: { status: { id: '10003' } } }] } }],
    ['comes with a warning of Jira', { body: { isLast: true, issues: [], warnings: ['Message localise'] } }],
    ['is not JSON', { raw: '<html>' }],
    ['is the one before', 'same']
  ])('says that it could not read them when the second page %s, although the first one had a pair', async (_name, second) => {
    const site = several(3)
    site.searchPageSize = 2
    let first: SiteAnswer
    site.onSearch = ({ asked, answer }) => {
      if (asked?.nextPageToken === undefined) return (first = answer())
      return second === 'same' ? first : second
    }
    const { found } = await read(site)
    expect(found).toMatchObject({ status: 'warn', reason: 'unreadable', details: [expect.stringMatching(/^the open tickets that have a Fix version could not be read \(HTTP \d+/)] })
  })
})

describe('what stops verify before its checks exits 1, with nothing on stdout', () => {
  const site = siteOf('team-managed', 'solo')
  const run = (args: string[], env?: Record<string, string>, manifest: unknown = manifestOf('solo'), on: Site = site) => runOnSite(sandbox, on, manifest, args, env)

  it.each([401, 403, 429, 503])('/myself answered %i', async (code) => {
    const result = await run(['verify', '--json'], CLASSIC, undefined, { ...site, answers: { 'GET /rest/api/3/myself': code } })
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.requests.every((request) => request.endsWith('/myself'))).toBe(true)
  })

  it('a rate limit in the middle of the facts', async () => {
    const result = await run(['verify', '--json'], CLASSIC, undefined, { ...site, answers: { 'POST /rest/api/3/workflows/preview': 429 } })
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain('rate limiting')
  })

  it('retries a preview answered 503, which writes nothing', async () => {
    const result = await run(['verify', '--json'], CLASSIC, undefined, { ...site, answers: { 'POST /rest/api/3/workflows/preview': 503 } })
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).not.toContain('may have been applied')
    expect(result.requests.filter((request) => request.endsWith('/workflows/preview'))).toHaveLength(4)
  })

  it.each([
    ['no credentials', ['verify', '--json'], {}, 'no Jira credentials found'],
    ['an unknown option', ['verify', '--fix'], CLASSIC, 'takes --json and --manifest <file> only'],
    ['--manifest with no file', ['verify', '--manifest'], CLASSIC, '--manifest takes a file'],
    ['a manifest that is not there', ['verify', '--json', '--manifest', 'nowhere.json'], CLASSIC, 'no manifest to read']
  ])('%s', async (_name, args, env, message) => {
    const result = await run(args, env)
    expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
    expect(result.stderr).toContain(message)
  })

  it.each(['{', '[]', '{}{}', ''])('a manifest that is %j', async (content) => {
    expect(await run(['verify', '--json'], CLASSIC, content)).toMatchObject({ code: 1, stdout: '', requests: [] })
  })
})

describe('--manifest and the text report', () => {
  const candidate = (content: unknown): string => {
    writeFileSync(path.join(sandbox.project, 'candidate.json'), JSON.stringify(content))
    return 'candidate.json'
  }
  afterEach(() => rmSync(path.join(sandbox.project, 'candidate.json'), { force: true }))

  it('reads the mapping, the key and the account of the file it is given', async () => {
    const withAccount = { ...manifestOf('solo'), skillsAccounts: { jira: 'candidate-account' } }
    const args = ['verify', '--json', '--manifest', candidate(withAccount)]
    const bare = { workflow: { tool: 'github-projects' } }
    expect((await runOnSite(sandbox, siteOf('team-managed', 'solo'), bare, args)).code).toBe(0)
    expect((await runOnSite(sandbox, siteOf('team-managed', 'solo'), bare, args, {})).stderr).toContain('sf tools add atlassian candidate-account')
  })

  it('does not repeat a token written as the account label', async () => {
    const run = await runOnSite(sandbox, siteOf('team-managed', 'solo'), { ...manifestOf('solo'), skillsAccounts: { jira: 'ATATT3xFf-canary' } }, ['verify'], {})
    expect(run).toMatchObject({ code: 1, stdout: '', requests: [] })
    expect(run.stderr).toContain('and not a token')
    expect(run.stderr).not.toContain('canary')
  })

  it('is not redirected by the environment', async () => {
    const env = { ...CLASSIC, JIRA_MANIFEST: candidate(manifestOf('solo')) }
    const run = await runOnSite(sandbox, siteOf('team-managed', 'solo'), { workflow: { tool: 'jira' } }, ['verify', '--json'], env)
    expect(run.code).toBe(2)
    expect((JSON.parse(run.stdout) as Report).project).toBeNull()
  })

  it('writes one line for each check, its details, its remediation, and a count', async () => {
    const site = siteOf('team-managed', 'solo')
    site.permissions.ADD_COMMENTS = false
    site.boards = []
    const run = await runOnSite(sandbox, site, manifestOf('solo'), ['verify'])
    expect(run.code).toBe(2)
    expect(run.stdout).toBe(
      [
        'Project: PROJ (team-managed)',
        'pass  mapping',
        'pass  project',
        'fail  permissions (missing)',
        '      the account lacks ADD_COMMENTS',
        '      -> Give the account of the token: ADD_COMMENTS on PROJ.',
        ...CHECKS.slice(3, -1).map((name) => `pass  ${name}`),
        'warn  board-columns (missing)',
        '      the project has no board',
        '      -> Create a board in Jira to see the tickets move.',
        '16 checks: 14 passed, 1 to look at, 1 failed, 0 not checked',
        ''
      ].join('\n')
    )
  })

  const text = async (change: (site: Site, manifest: Manifest) => void): Promise<string[]> => {
    const site = siteOf('team-managed', 'solo')
    const manifest = manifestOf('solo')
    change(site, manifest)
    const run = await runOnSite(sandbox, site, manifest, ['verify'])
    expect(run.code).toBe(2)
    return run.stdout.trimEnd().split('\n')
  }

  it('writes one remediation on a line', async () => {
    const lines = await text((site) => {
      status(site, '10007').category = 'TODO'
      status(site, '10006').category = 'DONE'
    })
    expect(lines.filter((line) => line.includes('->'))).toEqual(['      -> Map In Review to a status outside the Done category.', '      -> Map Done to a status of the Done category.'])
  })

  it('groups the checks that wait for the mapping in one line, and counts them apart from the failure', async () => {
    const lines = await text((_site, manifest) => (block(manifest).statuses.Done.id = '10001'))
    expect(lines.filter((line) => line.startsWith('fail') || line.startsWith('warn'))).toEqual(['fail  mapping (invalid)'])
    expect(lines.filter((line) => line.includes('not checked'))).toEqual([
      `not checked  ${[...AFTER_MAPPING, 'board-columns'].join(', ')} (fix mapping first)`,
      '16 checks: 5 passed, 0 to look at, 1 failed, 10 not checked'
    ])
    expect(lines.filter((line) => line.includes('->'))).toHaveLength(1)
  })

  it('writes one line for each check to fix first', async () => {
    const lines = await text((_site, manifest) => delete manifest.workflow.ticketKey)
    expect(lines.filter((line) => line.startsWith('not checked')).every((line) => / \(fix (mapping|project)(, project)? first\)$/.test(line))).toBe(true)
    expect(lines.at(-1)).toMatch(/ 1 failed, \d+ not checked$/)
  })

  it('still says what a check that waits did find', async () => {
    const lines = await text((site, manifest) => {
      site.statuses.push({ id: '10020', name: 'Terminé', rawName: 'Cancelled', category: 'DONE' })
      block(manifest).types['sf-story'].id = '10099'
    })
    expect(lines).toContain('      done-category: "Cancelled" (10020) is in the Done category and is not mapped: a ticket there counts as closed')
    expect(lines.at(-1)).toMatch(/ 1 failed, 7 not checked$/)
  })

  it('shows a check that fails by itself, although a part of it waits', async () => {
    const lines = await text((site, manifest) => {
      block(manifest).types['sf-story'].id = '10099'
      status(site, '10007').category = 'IN_PROGRESS'
    })
    expect(lines).toContain('fail  done-category (wrong)')
    expect(lines.at(-1)).toMatch(/ 2 failed, 6 not checked$/)
  })
})
