import { chmodSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import {
  addAccount,
  buildSandbox,
  CLASSIC,
  clearAccounts,
  expectNoPrivate,
  type Manifest,
  manifestOf,
  removeSandbox,
  type Run,
  runOnSite,
  type Sandbox,
  SCOPED,
  SETUP_CLASSIC,
  SETUP_SCOPED,
  type Site,
  siteOf
} from '../../helpers/jira-site-stub'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'

jest.setTimeout(120_000)

// FR-BRD-007 (#1581), slice 1: the checks and the dry run of the creation of a Jira project. `runOnSite` checks in every run that nothing was written, in Jira
// or on disk, and that no token, email, site, cloud id, account id or message of Jira came out, for the two accounts, under `bash -x`.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))
beforeEach(async () => {
  await clearAccounts(sandbox)
  await addAccount(sandbox, 'acme', CLASSIC)
  await addAccount(sandbox, 'admin', SETUP_CLASSIC)
})

const NAME = 'Mon projet & co'
const ENCODED = 'Mon%20projet%20%26%20co'
const ARGS = ['--name', NAME, '--account', 'admin', '--dry-run']
type Named = Manifest & { skillsAccounts?: { jira?: string } }
const project = (preset: 'solo' | 'team' = 'solo', change: (manifest: Named) => void = () => undefined): Named => {
  const manifest: Named = { ...manifestOf(preset), skillsAccounts: { jira: 'acme' } }
  change(manifest)
  return manifest
}
const freshSite = (more: Partial<Site> = {}): Site => ({ ...siteOf('team-managed', 'solo'), ...more })
const provision = (site: Site = freshSite(), manifest: unknown = project(), args = ARGS, env: Record<string, string> = {}): Promise<Run> =>
  runOnSite(sandbox, site, manifest, ['provision', ...args], env)

const READS = [
  'setup GET /rest/api/3/myself',
  'daily GET /rest/api/3/myself',
  'setup GET /rest/api/3/serverInfo',
  'daily GET /rest/api/3/serverInfo',
  'setup GET /rest/api/3/mypermissions?permissions=ADMINISTER',
  'setup GET /rest/api/3/projectvalidate/key?key=PROJ',
  `setup GET /rest/api/3/projectvalidate/validProjectName?name=${ENCODED}`
]
/** The numbered calls of a plan: `POST /rest/api/3/project`, and so on. */
const planned = (stdout: string): string[] => [...stdout.matchAll(/^ *\d+\. (.*)$/gm)].map(([, call]) => call)

describe('jira-cli.sh provision --dry-run (AC-5)', () => {
  it.each([
    ['solo', ['Backlog', 'In Progress', 'AI Testing', 'In Review', 'Done'], ['TODO', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'DONE'], 8],
    ['team', ['Backlog', 'Ready', 'In Progress', 'AI Testing', 'Human Testing', 'In Review', 'Done'], ['TODO', 'TODO', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'DONE'], 10]
  ] as const)('makes the reads, then prints every call that would write for the %s preset, in order', async (preset, names, categories, last) => {
    const run = await provision(freshSite(), project(preset))

    expect(run).toMatchObject({ code: 0, bodies: [] })
    expect(run.signed).toEqual(READS)
    expect(planned(run.stdout)).toEqual([
      'POST /rest/api/3/project',
      'PUT /rest/api/3/statuses',
      ...names.map(() => 'POST /rest/api/3/statuses'),
      'POST /rest/api/3/workflows/update',
      'DELETE /rest/api/3/statuses?id={statuses of the template}',
      'PUT /rest/api/3/project/{project}/features/jsw.agility.releases',
      'PUT /rest/api/3/project/{project}'
    ])
    expect([...run.stdout.matchAll(/creates "(.*)" in this project, category (.*)/g)].map(([, name, category]) => [name, category])).toEqual(names.map((name, index) => [name, categories[index]]))
    expect(run.stdout).toContain('it starts at {status:Backlog}')
    // Until the workflow is in place, and not one step later (D2)
    expect(run.stdout).toContain(`If a step from 2 to ${last} failed`)
    expect(planned(run.stdout)[last - 1]).toBe('POST /rest/api/3/workflows/update')
    expect(run.stdout).toContain('DELETE /rest/api/3/project/{project}?enableUndo=true')
  })

  it('says which accounts it used, by label, and that the calls themselves could not be checked', async () => {
    const { stdout } = await provision()
    expect(stdout).toMatch(/^Dry run: nothing was created, changed or deleted in Jira, and nothing was written on this machine\.\n/)
    expect(stdout).toContain(`Key and name   PROJ, "${NAME}"\n`)
    expect(stdout).toContain('Statuses       Backlog, In Progress, AI Testing, In Review, Done\n')
    expect(stdout).toContain('Setup account  admin (credentials entry, classic token)\n')
    expect(stdout).toContain('Daily account  acme (credentials entry, classic token)\n')
    expect(stdout).toContain('Not checked: Jira cannot judge these calls before the project exists')
  })

  it('reads the statuses without their case, and keeps their spelling', async () => {
    const run = await provision(
      freshSite(),
      project('solo', ({ workflow }) => {
        workflow.statuses[1].name = 'In progress'
      })
    )
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('creates "In progress" in this project, category IN_PROGRESS')
  })

  it('reads the manifest --manifest names, and that one only', async () => {
    writeFileSync(path.join(sandbox.dir, 'candidate.json'), JSON.stringify(project('team')))
    const run = await provision(freshSite(), {}, [...ARGS, '--manifest', path.join(sandbox.dir, 'candidate.json')])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('Human Testing')
  })
})

describe('without --dry-run', () => {
  // Only the marker of this command opens it, which the CLI sets after a person said yes (workflow.use-jira-create.spec.ts)
  it.each([[{}], [{ SF_WORKFLOW_ROUTED: 'yes' }], [{ SF_WORKFLOW_ROUTED: 'create-ticket' }]])('creates nothing, and reads neither Jira nor the credentials (%j)', async (env) => {
    const run = await provision(freshSite(), project(), ARGS.slice(0, -1), { ...CLASSIC, ...env })
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain('only a person on a terminal creates a Jira project')
    expect(run.stderr).toContain('Nothing was created.')
  })

  it('says it as JSON too, for a program', async () => {
    const run = await provision(freshSite(), project(), [...ARGS.slice(0, -1), '--json'])
    expect(run).toMatchObject({ code: 2, signed: [] })
    expect(JSON.parse(run.stdout)).toEqual({ provisionVersion: 1, outcome: 'nothing', project: null, statuses: [], removed: null, left: null, warnings: [] })
  })

  it.each([[[]], [['--dry-run']], [['--name', NAME, '--dry-run']], [['--account', 'admin', '--dry-run']], [['--name', '--account', 'admin', '--dry-run']], [[...ARGS, 'PROJ']], [[...ARGS, '--yes']]])(
    'exits 1 for the arguments %j',
    async (args) => {
      const run = await provision(freshSite(), project(), args)
      expect(run).toMatchObject({ code: 1, stdout: '', signed: [] })
      expect(run.stderr).toContain('usage: jira-cli.sh provision --name <name> --account <setup account> [--dry-run] [--json]')
    }
  )

  it('does not repeat an argument it does not know', async () => {
    const run = await provision(freshSite(), project(), [...ARGS, '--token=canary'])
    expect(run.code).toBe(1)
    expect(run.stderr).not.toContain('canary')
  })
})

describe('what is refused before Jira is called (exit 2)', () => {
  it.each([
    ['no key', (manifest: Named) => delete manifest.workflow.ticketKey, 'holds no Jira project key'],
    ['a key of 11 characters', (manifest: Named) => (manifest.workflow.ticketKey = { style: 'key', projectKey: 'ABCDEFGHIJK' }), 'ABCDEFGHIJK cannot be the key of a new project'],
    ['a key with _', (manifest: Named) => (manifest.workflow.ticketKey = { style: 'key', projectKey: 'MY_KEY' }), 'MY_KEY cannot be the key of a new project'],
    ['a status of its own', (manifest: Named) => manifest.workflow.statuses.push({ name: 'Cancelled' }), 'is not the list of a SaaSFoundry preset'],
    ['a status left out', (manifest: Named) => manifest.workflow.statuses.pop(), 'is not the list of a SaaSFoundry preset'],
    ['the statuses in another order', (manifest: Named) => manifest.workflow.statuses.reverse(), 'is not the list of a SaaSFoundry preset'],
    ['no status', (manifest: Named) => (manifest.workflow.statuses = []), 'is not the list of a SaaSFoundry preset'],
    ['no daily account', (manifest: Named) => delete manifest.skillsAccounts, 'Run `sf tools use jira <account>`']
  ])('%s', async (_case, change, says) => {
    const run = await provision(
      freshSite(),
      project('solo', (manifest) => void change(manifest))
    )
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain(says)
    expect(run.stderr).toContain('Nothing was created.')
  })

  it.each([
    'canary.atlassian.net',
    'Canary.Atlassian.NET',
    'canary@example.org',
    'https://canary',
    'ATATT3canary',
    'canary-0123456789-0123456789-0123456789',
    'canary\nproject',
    ' canary',
    'canary ',
    'canary xy '.repeat(8) + 'z'
  ])('the name %j, which it does not repeat', async (name) => {
    const run = await provision(freshSite(), project(), ['--name', name, '--account', 'admin', '--dry-run'])
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain('--name is not a name the project may have')
    expect(run.stderr).not.toContain('canary')
  })

  it.each(['Node.js app', 'example.com', 'v2.0', 'a longname'.repeat(8)])('but not the name %j', async (name) => {
    const run = await provision(freshSite(), project(), ['--name', name, '--account', 'admin', '--dry-run'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain(`Key and name   PROJ, "${name}"\n`)
  })

  it.each(['canary@example.org', 'ATATT3canary', '../canary'])('skillsAccounts.jira set to %j, which it does not repeat, even with a token in the environment', async (jira) => {
    const run = await provision(freshSite(), { ...project(), skillsAccounts: { jira } }, ARGS, CLASSIC)
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain('skillsAccounts.jira is not the label of an account')
    expect(run.stderr).toContain('Nothing was created.')
    expect(run.stderr).not.toContain('canary')
  })

  it.each(['canary@example.org', '../canary', 'ATATT3canary', '-canary', 'canary\nx'])('the account %j, which it does not repeat', async (account) => {
    const run = await provision(freshSite(), project(), ['--name', NAME, '--account', account, '--dry-run'])
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain('--account is not the label of an account')
    expect(run.stderr).not.toContain('canary')
  })

  // On macOS both open the same entry
  it.each(['acme', 'ACME'])('the daily account as the setup one (%s), whatever the environment holds', async (account) => {
    const run = await provision(freshSite(), project(), ['--name', NAME, '--account', account, '--dry-run'], CLASSIC)
    expect(run).toMatchObject({ code: 2, stdout: '', signed: [] })
    expect(run.stderr).toContain('--account names the account of the daily work')
  })
})

describe('the setup account (AC-6)', () => {
  it('is never replaced by the token of the environment, which the daily account still takes first', async () => {
    const run = await provision(freshSite(), project(), ARGS, CLASSIC)
    expect(run.code).toBe(0)
    expect(run.signed).toEqual(READS)
    expect(run.stdout).toContain('Setup account  admin (credentials entry, classic token)')
    expect(run.stdout).toContain('Daily account  acme (environment, classic token)')
  })

  it('is not looked for in the environment nor in a .env when neither the keychain nor an entry holds it', async () => {
    await clearAccounts(sandbox)
    await addAccount(sandbox, 'acme', CLASSIC)
    const dotenv = path.join(sandbox.project, '.env')
    writeFileSync(dotenv, 'ATLASSIAN_API_TOKEN=canary\n')
    try {
      const run = await provision(freshSite(), project(), ARGS, CLASSIC)
      expect(run).toMatchObject({ code: 1, stdout: '', signed: [] })
      expect(run.stderr).toContain("no Jira credentials found for the account 'admin'")
      expect(run.stderr).toContain('Run: sf tools add atlassian admin.')
      expect(run.stderr).toContain('Nothing was created.')
    } finally {
      rmSync(dotenv)
    }
  })

  it('comes from the keychain first, each account from its own item', async () => {
    await addAccount(sandbox, 'admin', SETUP_SCOPED, 'keychain')
    await addAccount(sandbox, 'acme', SCOPED, 'keychain')
    const run = await provision()
    expect(run.code).toBe(0)
    expect(run.signed).toEqual(READS)
    expect(run.stdout).toContain('Setup account  admin (keychain, scoped token)')
    expect(run.stdout).toContain('Daily account  acme (keychain, scoped token)')
  })

  it.each([
    ['admin', 'setup'],
    ['acme', 'daily']
  ])('names %s, the %s one, when its entry is not mode 0600', async (label, role) => {
    chmodSync(path.join(sandbox.dir, `home/.claude/credentials/atlassian/${label}.env`), 0o644)
    const run = await provision()
    expect(run).toMatchObject({ code: 1, stdout: '', signed: [] })
    expect(run.stderr).toContain(`the credentials entry of account '${label}' is not mode 0600`)
    expect(run.stderr).toContain(`The account was "${label}", the ${role} one. Nothing was created.`)
  })

  // A scoped token needs no site and a classic one no cloud id: a value left over from the other account would send the token elsewhere
  it.each([
    ['scoped', 'classic', { ...SETUP_SCOPED, ATLASSIAN_SITE: '' }, CLASSIC],
    ['classic', 'scoped', SETUP_CLASSIC, { ...SCOPED, ATLASSIAN_SITE: '' }]
  ])('may be %s when the daily one is %s, and each keeps its own values', async (setup, daily, admin, acme) => {
    await addAccount(sandbox, 'admin', admin)
    await addAccount(sandbox, 'acme', acme)
    const run = await provision()
    expect(run.code).toBe(0)
    expect(run.signed).toEqual(READS)
    expect(run.stdout).toContain(`admin (credentials entry, ${setup} token)`)
    expect(run.stdout).toContain(`acme (credentials entry, ${daily} token)`)
  })

  it('warns when both accounts hold one token', async () => {
    await addAccount(sandbox, 'acme', SETUP_CLASSIC)
    const run = await provision()
    expect(run.code).toBe(0)
    expect(run.stderr).toContain('! The accounts "admin" and "acme" hold the same token')
    await addAccount(sandbox, 'acme', CLASSIC)
    expect((await provision()).stderr).not.toContain('the same token')
  })

  it('is in the environment of no command the adapter starts, and neither is the daily one', async () => {
    const run = await provision(freshSite(), project(), ARGS, { ...SCOPED, LOG_ENVIRONMENT: '1', _jira_setup_token: 'canary', JIRA_CAUSE: 'canary' })
    expect(run.code).toBe(0)
    const environment = readFileSync(path.join(sandbox.log, 'environment'), 'utf8')
    expect(environment).toContain('PATH=')
    expect(environment).not.toContain('canary')
    expectNoPrivate(environment)
  })
})

describe('what Jira refuses (exit 2)', () => {
  it.each([
    [
      'two sites',
      { answers: { 'daily GET /rest/api/3/serverInfo': { body: { baseUrl: 'https://canary.atlassian.net' } } } },
      'the accounts "admin" (credentials entry) and "acme" (credentials entry) are not on the same Jira site',
      4
    ],
    [
      'a setup account that does not administer Jira',
      { answers: { 'setup GET /rest/api/3/mypermissions': { body: { permissions: { ADMINISTER: { havePermission: false } } } } } },
      'the account "admin" does not have the Administer Jira permission',
      5
    ],
    ['a key in use', { taken: { keys: ['PROJ'] } }, 'Jira does not accept PROJ as the key of a new project', 6],
    ['a key refused with a message alone', { answers: { 'GET /rest/api/3/projectvalidate/key': { body: { errorMessages: ['canary'], errors: {} } } } }, 'Jira does not accept PROJ', 6],
    ['a name in use', { taken: { names: [NAME] } }, 'Jira does not accept that name', 7],
    ['a name for which it finds no other', { answers: { 'GET /rest/api/3/projectvalidate/validProjectName': 404 } }, 'Jira does not accept that name', 7]
  ] as [string, Partial<Site>, string, number][])('%s', async (_case, more, says, calls) => {
    const run = await provision(freshSite(more))
    expect(run).toMatchObject({ code: 2, stdout: '' })
    // A key that is held is looked at once, for the text of an earlier run
    expect(run.signed).toEqual([...READS.slice(0, calls), ...(says.startsWith('Jira does not accept PROJ') ? ['setup GET /rest/api/3/project/PROJ'] : [])])
    expect(run.stderr).toContain(says)
    expect(run.stderr).toContain('Nothing was created.')
    expect(run.stderr).not.toContain('canary')
  })

  // A creation that worked and was not recorded: the same command must lead to that project, and never to a second one
  it.each([
    ['whole', 'Created with SaaSFoundry.', 'SaaSFoundry created it', null],
    ['unfinished', 'SaaSFoundry is setting up this project. Please do not use it yet. Run 0a', 'still setting it up', 'PROJ']
  ])('a key held by a project of an earlier run, %s: it is named, with the command that maps it', async (_case, description, says, left) => {
    const site = freshSite({ taken: { keys: ['PROJ'] }, answers: { 'GET /rest/api/3/project/PROJ': { body: { id: '10777', key: 'PROJ', description } } } })
    const text = await provision(site)
    expect(text).toMatchObject({ code: 2, stdout: '' })
    expect(text.stderr).toContain(says)
    expect(text.stderr).toContain('`sf workflow use <template> --project-key PROJ`')
    const json = await provision(site, project(), [...ARGS, '--json'])
    expect(json.code).toBe(2)
    expect(JSON.parse(json.stdout)).toMatchObject({ outcome: 'exists', project: { id: '10777', key: 'PROJ' }, left })
  })

  it.each([
    ['another project', { id: '10777', key: 'PROJ', description: 'Created with SaaSFoundry. canary' }],
    ['no description', { id: '10777', key: 'PROJ' }],
    ['a former key', { id: '10777', key: 'NEXT', description: 'Created with SaaSFoundry.' }]
  ])('but not %s', async (_case, body) => {
    const run = await provision(freshSite({ taken: { keys: ['PROJ'] }, answers: { 'GET /rest/api/3/project/PROJ': { body } } }), project(), [...ARGS, '--json'])
    expect(run.code).toBe(2)
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: 'nothing', project: null, left: null })
    expect(run.stderr).toContain('Jira does not accept PROJ')
    expect(run.stderr).not.toContain('canary')
  })

  it('gives a dry run as JSON too, without the calls', async () => {
    const run = await provision(freshSite(), project(), [...ARGS, '--json'])
    expect(run).toMatchObject({ code: 0, stdout: '{"provisionVersion":1,"outcome":"nothing","project":null,"statuses":[],"removed":null,"left":null,"warnings":[]}\n' })
    expect(run.signed).toEqual(READS)
  })

  it('names the three places where a key can hide', async () => {
    const { stderr } = await provision(freshSite({ taken: { keys: ['PROJ'] } }))
    for (const place of ['by a project', 'before it was renamed', 'in the trash']) expect(stderr).toContain(place)
  })

  // A real site gives a text that is no JSON. Atlassian documents a JSON text: both are read
  it.each([
    ['the name as a JSON text', { body: NAME }, 0],
    ['another name as a JSON text', { body: `${NAME} 2` }, 2],
    ['the name with a line end', { raw: `${NAME}\n` }, 0],
    ['another name as a text', { raw: `${NAME} 2` }, 2]
  ] as [string, Site['answers'][string], number][])('compares %s with the one it asked', async (_case, answer, code) => {
    const run = await provision(freshSite({ answers: { 'GET /rest/api/3/projectvalidate/validProjectName': answer } }))
    expect(run.code).toBe(code)
    expect(run.stderr.includes('Jira does not accept that name')).toBe(code === 2)
    expect(run.stderr).not.toContain(`${NAME} 2`)
  })

  it('takes one address written in two ways for one site', async () => {
    const answers = { 'daily GET /rest/api/3/serverInfo': { body: { baseUrl: 'https://Placeholder-Site.atlassian.net/' } } }
    expect((await provision(freshSite({ answers }))).code).toBe(0)
  })
})

describe('what Jira does not answer (exit 1)', () => {
  it.each([
    ['the setup account cannot sign in', { 'setup GET /rest/api/3/myself': 401 }, 'token expired or lacks a scope', 'The account was "admin" (credentials entry), the setup one.', 1],
    ['the daily account cannot sign in', { 'daily GET /rest/api/3/myself': 401 }, 'token expired or lacks a scope', 'The account was "acme" (credentials entry), the daily one.', 2],
    ['the permissions cannot be read', { 'setup GET /rest/api/3/mypermissions': 403 }, 'permission denied', 'The account was "admin" (credentials entry), the setup one.', 5],
    ['no account id', { 'setup GET /rest/api/3/myself': { body: { accountId: '' } } }, 'cannot be read', 'the setup one', 1],
    ['a page instead of the site', { 'setup GET /rest/api/3/serverInfo': { raw: '<html>canary</html>' } }, 'cannot be read', 'the setup one', 3],
    ['no address', { 'daily GET /rest/api/3/serverInfo': { body: { baseUrl: '' } } }, 'cannot be read', 'the daily one', 4],
    ['a permission with no value', { 'setup GET /rest/api/3/mypermissions': { body: { permissions: { ADMINISTER: {} } } } }, 'cannot be read', 'the setup one', 5],
    ['no judgement on the key', { 'GET /rest/api/3/projectvalidate/key': { body: {} } }, 'cannot be read', 'the setup one', 6],
    ['no name', { 'GET /rest/api/3/projectvalidate/validProjectName': { body: null } }, 'cannot be read', 'the setup one', 7],
    ['an empty name', { 'GET /rest/api/3/projectvalidate/validProjectName': { raw: '' } }, 'cannot be read', 'the setup one', 7],
    ['a page instead of a name', { 'GET /rest/api/3/projectvalidate/validProjectName': { raw: '<html>canary</html>' } }, 'cannot be read', 'the setup one', 7],
    ['an object instead of a name', { 'GET /rest/api/3/projectvalidate/validProjectName': { body: { name: 'canary' } } }, 'cannot be read', 'the setup one', 7],
    ['no permission to ask for a name', { 'GET /rest/api/3/projectvalidate/validProjectName': 403 }, 'permission denied', 'the setup one', 7]
  ] as [string, Site['answers'], string, string, number][])('%s', async (_case, answers, says, whose, calls) => {
    const run = await provision(freshSite({ answers }))
    expect(run).toMatchObject({ code: 1, stdout: '' })
    expect(run.signed).toEqual(READS.slice(0, calls))
    expect(run.stderr).toContain(says)
    expect(run.stderr).toContain(whose)
    expect(run.stderr).toContain('Nothing was created.')
    expect(run.stderr).not.toContain('canary')
  })

  // The label alone would blame an entry nobody read
  it.each([
    ['a token Jira refuses', { 'daily GET /rest/api/3/myself': 401 }, CLASSIC, 'The account was "acme" (environment), the daily one.'],
    ['a value that is missing', {}, { ATLASSIAN_API_TOKEN: 'canary' }, 'The account was "acme" (environment), the daily one.'],
    [
      'another site',
      { 'daily GET /rest/api/3/serverInfo': { body: { baseUrl: 'https://canary.atlassian.net' } } },
      CLASSIC,
      'the accounts "admin" (credentials entry) and "acme" (environment) are not'
    ]
  ] as [string, Site['answers'], Record<string, string>, string][])('says that the daily account came from the environment: %s', async (_case, answers, env, says) => {
    const run = await provision(freshSite({ answers }), project(), ARGS, env)
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain(says)
    expect(run.stderr).not.toContain('canary')
  })

  // Whatever call of jq fails, with or without an exit code: the whole plan or none of it
  describe.each(['0', '5'])('never prints a plan in part when jq gives nothing (exit %s)', (exit) => {
    const whole = once(() => provision())
    eachJqCall({
      calls: 19,
      count: async () => (await whole()).jqCalls,
      check: async (call) => {
        const { stdout } = await whole()
        const run = await provision(freshSite(), project(), ARGS, { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: exit })
        expect(run.stdout).toBe(run.code === 0 ? stdout : '')
        // An address that could not be read is not another site
        expect(run.stderr).not.toContain('not on the same Jira site')
      }
    })
  })

  it('names the scopes of the setup token, for a scoped one only', async () => {
    const answers = { 'setup GET /rest/api/3/mypermissions': 401 }
    expect((await provision(freshSite({ answers }))).stderr).not.toContain('manage:jira-project')
    await addAccount(sandbox, 'admin', SETUP_SCOPED)
    expect((await provision(freshSite({ answers }))).stderr).toContain('Its token needs read:jira-user, read:jira-work, manage:jira-project and manage:jira-configuration.')
  })

  it('stops at a cut connection', async () => {
    const run = await provision(freshSite({ before: () => ({ gives: 'lost' }) }))
    expect(run).toMatchObject({ code: 1, stdout: '' })
    expect(run.signed).toEqual(READS.slice(0, 6))
    expect(run.stderr).toContain('could not reach Jira')
    expect(run.stderr).toContain('Nothing was created.')
  })
})
