import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

import inquirer from 'inquirer'

const mockHome = { dir: join(tmpdir(), `sf-use-jira-create-home-${process.pid}`) }
jest.mock('inquirer')
jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome.dir }))

import { parseUseArgs, workflowCommand } from '../../../commands/workflow'
import type { SaaSFoundryManifest } from '../../../types'
import { SHIPPED_COMMITLINT_CONFIG } from '../../../workflow/commitlint-config'
import { spawnSync } from '../../helpers/bounded-child'
import { saveTemplate } from '../../helpers/generated-project'
import { type NewSite, newSite, type World, writesOf } from '../../helpers/jira-new-project'
import { at, buildProvisionSandbox, NAME } from '../../helpers/jira-provision-run'
import { expectNoPrivate, removeSandbox, SETUP_CLASSIC, addAccount, seen, serveSite, type Sandbox, type SiteAnswer } from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

/**
 * `sf workflow use --create-project` (#1581, slice 4; AC-6 to AC-8): the CLI and the adapter it ships, on the stub on which a project is created. Every run
 * checks that no status of the site was touched, that no private value came out, and that the label of the setup account is in no file.
 */
const ARGS = ['solo', '--create-project', '--project-key', 'PROJ', '--project-name', NAME, '--account', 'admin']
const MAP = 'sf workflow use solo --project-key PROJ'
const CREATED = 'was created, with its statuses and its workflow'
const NOTHING_IN_FOLDER = 'Nothing was written in the folder on this computer (.saasfoundry.json and the skills).'
const mockedPrompt = inquirer.prompt as unknown as jest.Mock

interface Question {
  name: string
  message: string
  default?: unknown
  choices?: { name: string; value: string }[]
  validate?: (input: string) => boolean | string
}

let s: Sandbox
let env: NodeJS.ProcessEnv
let cwd: string
let exitCode: typeof process.exitCode
let tty: (boolean | undefined)[]
let spies: jest.SpyInstance[]
let out: string[]
let err: string[]
let questions: Question[]

const file = (name: string): string => join(s.project, name)
const saved = (): SaaSFoundryManifest => JSON.parse(readFileSync(file('.saasfoundry.json'), 'utf8'))
const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '')
const said = (): string => plain([...out, ...err].join('\n'))
const setTTY = (input: boolean | undefined, output = input): void => {
  Object.defineProperty(process.stdin, 'isTTY', { value: input, configurable: true })
  Object.defineProperty(process.stdout, 'isTTY', { value: output, configurable: true })
}
const projectFiles = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(s.project, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((name) => [relative(s.project, name), readFileSync(name, 'latin1')])
  )

function projectWith(workflow: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): void {
  const manifest = {
    version: '1.6.0',
    structure: 'cli',
    projectName: 'acme',
    mainBranch: 'main',
    skillsAccounts: { jira: 'acme' },
    workflow: { tool: 'jira', workingBranch: 'develop', prTargetBranch: 'develop', commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] }, ...workflow },
    ...rest
  }
  writeFileSync(file('.saasfoundry.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(file('AGENTS.md'), '# acme\n\n## Workflow System\n\n- **Tool**: GitHub Projects\n\n## Next\n')
  writeFileSync(file('commitlint.config.mjs'), readFileSync(SHIPPED_COMMITLINT_CONFIG, 'utf8'))
}

/** Answers by the name of the question. The type for sf-task is the one of the French template: its name tells nothing. The last one is on the job of pull requests. */
function answering(answers: Record<string, unknown> = {}): void {
  const given: Record<string, unknown> = { create: 'PROJ', id: '10112', prListener: false, ...answers }
  mockedPrompt.mockImplementation(async ([question]: Question[]) => {
    questions.push(question)
    if (!(question.name in given)) throw new Error(`no answer for ${question.name}`)
    return { [question.name]: given[question.name] }
  })
}

async function use(site: NewSite, args: string[] = ARGS): Promise<number> {
  Object.assign(process.env, await serveSite(s, site, {}))
  out = []
  err = []
  questions = []
  process.exitCode = undefined
  const listeners = process.listenerCount('SIGTERM')
  let code = 0
  await workflowCommand('use', ...args).catch((error: Error) => {
    const exit = /^process\.exit\((\d+)\)$/.exec(error.message)
    code = exit ? Number(exit[1]) : 70
    if (!exit) err.push(error.message)
  })
  expectSafe(site, said())
  // A listener left behind would keep a later signal from ending the process
  expect(process.listenerCount('SIGTERM')).toBe(listeners)
  return code || Number(process.exitCode ?? 0)
}
function expectSafe(site: NewSite, text: string): void {
  seen(s)
  expect(site.world.harm).toEqual([])
  expect(readdirSync(join(s.dir, 'tmp'))).toEqual([])
  expectNoPrivate(text)
  expect(writesOf(site).filter((request) => request.startsWith('POST project')).length).toBeLessThanOrEqual(1)
  const files = projectFiles()
  expectNoPrivate(Object.values(files).join('\n'))
  expect(files['.saasfoundry.json']).not.toContain('admin')
}

/** A run that creates nothing in Jira and changes no file. */
async function refused(site: NewSite, args: string[] = ARGS): Promise<number> {
  const before = projectFiles()
  const code = await use(site, args)
  expect(projectFiles()).toEqual(before)
  expect(writesOf(site)).toEqual([])
  return code
}
/** The site as Jira answers once PROJ is taken. */
const taken = (site: NewSite): NewSite => Object.assign(site, { taken: { keys: ['PROJ'] }, before: undefined })
const held = (description: string): NewSite => taken(newSite((world: World) => void world.projects.push({ id: '10777', key: 'PROJ', name: 'x', description, style: 'next-gen', trashed: false })))

beforeEach(async () => {
  s = await buildProvisionSandbox()
  mkdirSync(mockHome.dir, { recursive: true })
  env = { ...process.env }
  for (const key of Object.keys(process.env)) if (/^(ATLASSIAN|JIRA|SF_WORKFLOW)_|_proxy$/i.test(key)) delete process.env[key]
  cwd = process.cwd()
  exitCode = process.exitCode
  tty = [process.stdin.isTTY, process.stdout.isTTY]
  process.chdir(s.project)
  setTTY(true)
  mockedPrompt.mockReset()
  questions = []
  answering()
  projectWith()
  spies = [
    jest.spyOn(console, 'log').mockImplementation((...parts) => void out.push(parts.join(' '))),
    ...(['error', 'warn'] as const).map((method) => jest.spyOn(console, method).mockImplementation((...parts) => void err.push(parts.join(' ')))),
    jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`)
    }) as never)
  ]
})
afterEach(async () => {
  for (const spy of spies) spy.mockRestore()
  process.chdir(cwd)
  process.exitCode = exitCode
  setTTY(tty[0], tty[1])
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
  chmodSync(s.project, 0o755)
  rmSync(mockHome.dir, { recursive: true, force: true })
  await removeSandbox(s)
})

describe('a person who says yes', () => {
  it.each([
    ['solo', 5],
    ['saasfoundry', 7]
  ])('gets the %s project, mapped, recorded and checked', async (template, count) => {
    const site = newSite()
    expect(await use(site, [template, ...ARGS.slice(1)])).toBe(0)
    const { workflow } = saved()
    expect(workflow).toMatchObject({ tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description' } })
    // The ids Jira gave to the statuses of the project, under the names of the workflow
    const ids = Object.fromEntries(site.world.statuses.filter(({ project }) => project !== undefined).map(({ name, id }) => [name, { id, name }]))
    expect(Object.keys(ids)).toHaveLength(count)
    expect(workflow?.jira?.statuses).toEqual(ids)
    expect(workflow?.jira?.types).toEqual({ 'sf-epic': { id: '10110' }, 'sf-story': { id: '10113' }, 'sf-task': { id: '10112' }, 'sf-issue': { id: '10115' } })
    expect(workflow?.jira?.subtaskType).toEqual({ id: '10111' })
    expect(existsSync(file('.claude/skills/sf-tool-jira/jira-cli.sh'))).toBe(true)
    expect(said()).toContain('0 failed')
  })

  it('has read before the question what will be there, and what stays to do by hand', async () => {
    const site = newSite()
    let before = ''
    mockedPrompt.mockImplementation(async ([question]: Question[]) => {
      questions.push(question)
      if (question.name !== 'create') return { id: '10112' }
      before = said()
      expect(writesOf(site)).toEqual([])
      // The key is typed: a key pressed by habit agrees to nothing
      expect(question).toMatchObject({ type: 'input', message: expect.stringContaining('Type its key, PROJ') })
      expect(question.default).toBeUndefined()
      return { create: ' PROJ ' }
    })
    expect(await use(site)).toBe(0)
    expect(before).toContain(`PROJ, "${NAME}"`)
    expect(before).toContain('Backlog, In Progress, AI Testing, In Review, Done')
    expect(before).toContain('everybody on the Jira site')
    expect(before).toMatch(/By hand after {2}the columns of the board.*a type for spikes/)
    expect(before).toContain('trash of Jira')
    // Then the steps as they come, and what is left, the columns last
    expect(said()).toContain('- Create project PROJ')
    const left = said().slice(said().indexOf('Left to do in Jira'))
    expect(left).toContain('A spike has no type')
    // The check gives no other advice for what is told here, and none for a field no create screen of such a project lists
    expect(said()).not.toMatch(/Fix versions to the create screen|to workflow\.jira\.types/)
    expect(left).toMatch(/Make these columns, in this order.*1\. Backlog, 2\. In Progress, 3\. AI Testing, 4\. In Review, 5\. Done\.\n\n {3}The mapping command/)
  })

  it('is asked for a type only when its name does not tell, and never for a spike', async () => {
    await use(newSite())
    expect(questions.map(({ name }) => name)).toEqual(['create', 'id', 'prListener'])
    expect(questions[1].message).toContain('sf-task')

    projectWith()
    expect(await use(siteWithTask('Task'))).toBe(0)
    expect(questions.map(({ name }) => name)).toEqual(['create', 'prListener'])
    expect(saved().workflow?.jira?.types['sf-task']).toEqual({ id: '10112' })
  })

  /** The new project as Jira gives it, with this name for its type of tasks. */
  const siteWithTask = (name: string): NewSite => {
    const site = newSite()
    const live = site.live!
    site.live = (request) => JSON.parse(JSON.stringify(live(request)).replaceAll('Tâche factice', name)) as SiteAnswer
    return site
  }

  // #1632 — the selected entry, and still a question: a French name is not taken in silence
  it('confirms the type a French name proposes, and reads what it is for', async () => {
    expect(await use(siteWithTask('Tâche'))).toBe(0)
    expect(questions.map(({ name }) => name)).toEqual(['create', 'id', 'prListener'])
    expect(questions[1]).toMatchObject({ default: '10112', message: 'Jira issue type for sf-task (proposed: the selected one) - Delivers a technical action (refactor, infra, tooling):' })
    expect(saved().workflow?.jira?.types['sf-task']).toEqual({ id: '10112' })
  })

  it('gives what the options do not, the setup account apart from the daily one', async () => {
    answering({ origin: 'create', projectKey: 'PROJ', projectName: NAME, account: 'admin' })
    expect(await use(newSite(), ['solo'])).toBe(0)
    expect(questions.map(({ name }) => name)).toEqual(['origin', 'projectKey', 'projectName', 'account', 'create', 'id', 'prListener'])
    const [, key, , account] = questions
    for (const refusedKey of ['P', 'PROJ_1', 'proj', 'ABCDEFGHIJK']) expect(key.validate!(refusedKey)).not.toBe(true)
    for (const refusedAccount of ['acme', 'ACME', 'me@example.org', '-x', '']) expect(account.validate!(refusedAccount)).not.toBe(true)
    expect(account.validate!('admin')).toBe(true)
  })

  it('is told, before the question, when both accounts hold one token', async () => {
    await addAccount(s, 'acme', SETUP_CLASSIC)
    answering({ create: '' })
    expect(await refused(newSite())).toBe(2)
    expect(said()).toContain('hold the same token')
  })

  it('replaces the project of a mapping, and says so', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'OLD' }, jira: { statuses: { Backlog: { id: '999' } }, types: {}, subtaskType: { id: '998' } } })
    expect(await use(newSite())).toBe(0)
    expect(said()).toContain('Replaces       OLD')
    expect(JSON.stringify(saved().workflow?.jira)).not.toContain('999')
  })
})

describe('what the project uses today and leaves behind is said before the question', () => {
  const OLD_KEY = 'Replaces       OLD, for this project. The project OLD and its tickets stay in Jira'
  it.each<[string, Record<string, unknown>, string, string]>([
    ['a key with no mapping', { ticketKey: { style: 'key', projectKey: 'OLD' } }, 'solo', OLD_KEY],
    ['the address of an older manifest', { projectUrl: 'https://your-domain.atlassian.net/browse/OLD' }, 'solo', OLD_KEY],
    ['an address with no key', { projectUrl: 'https://your-domain.atlassian.net/' }, 'solo', 'Replaces       the Jira project of .saasfoundry.json'],
    ['a GitHub board', { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/1' }, 'with-jira', 'Its board and its issues stay on GitHub']
  ])('%s', async (_case, workflow, template, says) => {
    projectWith(workflow)
    saveTemplate(mockHome.dir, 'jira')
    let before = ''
    mockedPrompt.mockImplementation(async () => {
      before = said()
      return { create: '' }
    })
    expect(await refused(newSite(), [template, ...ARGS.slice(1)])).toBe(2)
    expect(before).toContain(says)
    expect(before).not.toContain('your-domain')
  })

  it('and nothing when the key is the one it declares', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    answering({ create: '' })
    expect(await refused(newSite())).toBe(2)
    expect(said()).not.toContain('Replaces')
  })
})

describe('nobody else creates a project', () => {
  it.each(['', 'y', 'proj', 'PROJ2'])('not an answer that is not the key (%j)', async (create) => {
    answering({ create })
    expect(await refused(newSite())).toBe(2)
    expect(said()).toContain('It was not confirmed.')
    expect(said()).toContain('Nothing was written.')
  })

  it.each([
    ['no terminal', false, false],
    ['no terminal to answer', false, true],
    ['no terminal to read', true, false]
  ])('not a run with %s, even with the marker in its environment: it gets the plan and the command', async (_case, input, output) => {
    setTTY(input, output)
    process.env.SF_WORKFLOW_ROUTED = 'provision'
    mockedPrompt.mockRejectedValue(new Error('nothing may be asked'))
    expect(await refused(newSite())).toBe(2)
    expect(said()).toContain('POST /rest/api/3/project')
    expect(said()).toContain('everybody on the Jira site')
    expect(said()).toContain('Only a person on a terminal creates a Jira project')
    expect(said()).toContain(`sf workflow use solo --create-project --project-key PROJ --project-name '${NAME}' --account admin`)
  })

  it.each([true, false])('not --dry-run, which exits 0 (terminal: %s)', async (terminal) => {
    setTTY(terminal)
    expect(await refused(newSite(), [...ARGS, '--dry-run'])).toBe(0)
    expect(questions).toEqual([])
    expect(said()).toContain('Dry run: nothing was created')
  })

  it('names what is missing without a terminal', async () => {
    setTTY(false)
    expect(await refused(newSite(), ['solo', '--create-project'])).toBe(2)
    expect(said()).toContain('Add --project-key <KEY>, --project-name <name>, --account <setup account>.')
  })

  it('sets the marker in one place of the CLI', () => {
    const root = join(__dirname, '../../..')
    const sources = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.parentPath.includes('__tests__'))
      .map((entry) => join(entry.parentPath, entry.name))
    expect(sources.filter((name) => /SF_WORKFLOW_ROUTED\W+provision/.test(readFileSync(name, 'utf8'))).map((name) => relative(root, name))).toEqual(['utils/jira-adapter-run.ts'])
  })
})

describe('what can be refused is refused before the first write in Jira', () => {
  it.each<[string, () => void, string, number]>([
    ['a project with no daily account', () => projectWith({}, { skillsAccounts: {} }), 'names no Jira account for the daily work', 2],
    ['a commit pattern the key cannot go in', () => projectWith({ commitFormat: { pattern: 4 } }), 'commitFormat.pattern is not a text', 2],
    ['an app whose manifest is broken', () => brokenApp(), 'is not valid JSON', 2],
    ['a folder that cannot be written', () => chmodSync(s.project, 0o555), 'could not record a new Jira project', 1]
  ])('%s, with no call at all', async (_case, prepare, says, code) => {
    prepare()
    expect(await refused(newSite())).toBe(code)
    expect(said()).toContain(says)
    expect(seen(s).requests).toEqual([])
    expect(questions).toEqual([])
  })
  const brokenApp = (): void => {
    projectWith({}, { structure: 'multirepo' })
    mkdirSync(file('apps/acme-api'), { recursive: true })
    writeFileSync(file('apps/acme-api/.saasfoundry.json'), '{')
  }

  it.each<[string, () => string[], (site: NewSite) => void, string]>([
    ['the daily account as the setup one', () => [...ARGS.slice(0, -1), 'acme'], () => undefined, 'Administration rights are for the setup only'],
    ['a key somebody else holds', () => ARGS, taken, 'Jira does not accept PROJ'],
    ['a name somebody else holds', () => ARGS, (site) => Object.assign(site, { taken: { names: [NAME] } }), 'If you created it with this command, map it']
  ])('%s', async (_case, args, change, says) => {
    const site = newSite()
    change(site)
    expect(await refused(site, args())).toBe(2)
    expect(said()).toContain(says)
    expect(questions).toEqual([])
  })

  it('a key that cannot be one, which is not repeated', async () => {
    for (const key of ['PROJ_1', 'https://your-domain.atlassian.net/browse/PROJ', 'ATATT3XFFGF0']) {
      expect(await refused(newSite(), ['solo', '--create-project', `--project-key=${key}`])).toBe(2)
      expect(said()).not.toContain(key)
    }
  })

  it('another tool, and options that do not go together', async () => {
    projectWith({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/1' })
    expect(await refused(newSite())).toBe(1)
    expect(said()).toContain('--create-project creates a Jira project')
    projectWith({ tool: 'none' })
    expect(await refused(newSite())).toBe(1)
    expect(said()).toContain('this workflow uses no ticket tool')
    expect(said()).toContain('`sf workflow create <name>`, then run `sf workflow use <name> --create-project`')
    expect(() => parseUseArgs(['solo', '--create-project', '--mapping', 'x'])).toThrow('exclusive')
    for (const alone of [['--dry-run'], ['--account', 'admin'], ['--project-name', 'x']]) expect(() => parseUseArgs(['solo', ...alone])).toThrow('go with --create-project')
  })
})

describe('a creation that does not end well says what is in Jira', () => {
  const UPDATE = 'POST /rest/api/3/workflows/update'
  const CREATE = 'POST /rest/api/3/project'
  const run = async (site: NewSite): Promise<number> => {
    const before = projectFiles()
    const code = await use(site)
    expect(projectFiles()).toEqual(before)
    return code
  }

  it('in the trash', async () => {
    expect(await run(at(newSite(), UPDATE, () => ({ gives: 400 })))).toBe(1)
    expect(said()).toContain('is in the trash of Jira')
    expect(said()).toContain(NOTHING_IN_FOLDER)
    expect(said()).not.toContain('Nothing was created')
  })

  it.each<[string, NewSite, string]>([
    ['left, with a ticket in it', at(newSite(), UPDATE, (_request, site) => ((site.world.tickets = 1), { gives: 400 })), 'the command could not finish it'],
    ['not known, after an answer that was lost', at(newSite(), CREATE, () => ({ gives: 'lost' })), 'A Jira project PROJ may be there']
  ])('%s: how to go on with that one', async (_case, site, says) => {
    expect(await run(site)).toBe(1)
    expect(said()).toContain(says)
    expect(said()).toContain(MAP)
    expect(said()).toContain('Do not create another project before.')
    expect(said()).toContain(NOTHING_IN_FOLDER)
    expect(said()).not.toMatch(/Nothing was created|another key\./)
  })

  it('none, when Jira refused it', async () => {
    expect(await run(at(newSite(), CREATE, () => ({ gives: 400 })))).toBe(1)
    expect(said()).toContain(`Nothing was created in Jira. ${NOTHING_IN_FOLDER}`)
  })

  it('whole, and its types cannot be read', async () => {
    const site = newSite()
    let created = false
    at(site, 'PUT /rest/api/3/project/', () => void (created = true))
    at(site, 'GET /rest/api/3/project/PROJ', () => (created ? { gives: 403 } : undefined))
    expect(await run(site)).not.toBe(0)
    expect(said()).toContain(CREATED)
    expect(said()).toContain(NOTHING_IN_FOLDER)
    expect(said()).toContain(`does not name it yet. Once what stopped the command is settled, map it: ${MAP}`)
  })
})

describe('a project that was created and not recorded', () => {
  /** The manifest changes while Jira works, so the command does not write over it. */
  async function notRecorded(): Promise<NewSite> {
    const site = at(newSite(), 'PUT /rest/api/3/project/', () => projectWith({ requireCodeReview: true }, { skillsAccounts: { jira: 'ACME2' } }))
    expect(await use(site)).toBe(2)
    expect(said()).toContain('changed while the Jira project was being created')
    expect(said()).toContain(NOTHING_IN_FOLDER)
    expect(said()).toContain('Do not create another one.')
    expect(said()).toContain(MAP)
    expect(saved().workflow).not.toHaveProperty('jira')
    projectWith()
    return taken(site)
  }

  it('is found by the same command, which maps it and creates no other', async () => {
    const site = await notRecorded()
    const writes = writesOf(site).length
    answering({ mapExisting: true, apply: true })
    const pick = mockedPrompt.getMockImplementation()!
    const free = site.world.statuses.filter(({ project }) => project !== undefined)
    mockedPrompt.mockImplementation(async (asked: Question[]) => {
      const name = /status for (.+?)(?: \(proposed|:)/.exec(asked[0].message)?.[1]
      if (asked[0].name !== 'id') return pick(asked)
      questions.push(asked[0])
      if (name) return { id: free.find((status) => status.name === name)!.id }
      return { id: asked[0].message.includes('sf-spike') ? '' : (asked[0].default as string) || '10112' }
    })
    expect(await use(site)).toBe(0)
    expect(said()).toContain('No other one is created')
    expect(writesOf(site)).toHaveLength(writes)
    expect(saved().workflow?.jira?.statuses).toMatchObject({ Backlog: { id: free[0].id } })
  })

  it('is named to a run with no terminal', async () => {
    const site = await notRecorded()
    setTTY(false)
    expect(await use(site)).toBe(2)
    expect(said()).toContain('the project PROJ is there already, and SaaSFoundry created it')
  })

  it('is not mapped without a yes, nor offered while a run may be at work on it', async () => {
    answering({ mapExisting: false })
    expect(await refused(held('Created with SaaSFoundry.'))).toBe(2)
    expect(questions.map(({ name }) => name)).toEqual(['mapExisting'])
    expect(await refused(held('SaaSFoundry is setting up this project. Please do not use it yet. Run 00'))).toBe(2)
    expect(questions).toEqual([])
    expect(said()).toContain('still setting it up')
    expect(said()).toContain('Do not create a second one before.')
  })
})

describe('once the project is recorded', () => {
  // No other listener is there at these moments: the reads and the questions have not started, or have ended
  it.each<['log' | 'error', string, NodeJS.Signals]>([
    ['log', 'was created, with its statuses', 'SIGINT'],
    ['error', 'Reading the issue types', 'SIGTERM'],
    ['log', 'The mapping written in', 'SIGHUP'],
    ['log', 'names a ticket by', 'SIGINT'],
    ['log', 'Checking the Jira project', 'SIGTERM']
  ])('a signal that comes at %s "%s" names the project (%s)', async (method, moment, signal) => {
    const kill = jest.spyOn(process, 'kill').mockReturnValue(true)
    try {
      const site = newSite()
      const before = process.listenerCount(signal)
      let sent = false
      const spy = jest.spyOn(console, method).mockImplementation((...parts) => {
        ;(method === 'log' ? out : err).push(parts.join(' '))
        if (sent || !parts.join(' ').includes(moment)) return
        sent = true
        process.emit(signal, signal)
      })
      spies.push(spy)
      await use(site)
      expect(sent).toBe(true)
      expect(process.listenerCount(signal)).toBe(before)
      expect(kill).toHaveBeenCalledWith(process.pid, signal)
      expect(said()).toContain('Interrupted.')
      expect(said()).toContain('Do not create another one.')
      expect(said()).toContain(MAP)
    } finally {
      kill.mockRestore()
    }
  })

  it('a check that fails is one to fix: the manifest keeps the project', async () => {
    const site = newSite()
    site.answers = { 'GET /rest/api/3/mypermissions?projectKey': { body: { permissions: {} } } }
    expect(await use(site)).toBe(2)
    expect(saved().workflow?.ticketKey).toEqual({ style: 'key', projectKey: 'PROJ' })
    expect(said()).toContain('The daily account cannot run the workflow on it yet')
    expect(said()).toContain('.saasfoundry.json names it. Do not create another one.')
    // The columns are told all the same
    expect(said()).toContain('Make these columns')
  })
})

describe('Ctrl-C on a real terminal', () => {
  const python = (): string => spawnSync('/usr/bin/which', ['python3'], { encoding: 'utf8', env }).stdout.trim()
  /** The built command in a terminal. Not `spawnSync`: the site is served by this process. */
  async function session(site: NewSite, steps: [string, string][], extra: NodeJS.ProcessEnv = {}): Promise<string> {
    const served = { ...(await serveSite(s, site, {})), ...extra }
    const args = [join(__dirname, '../../helpers/pty-session.py'), JSON.stringify(steps), process.execPath, join(__dirname, '../../../../bin/sf.js'), 'workflow', 'use', ...ARGS]
    const output = await new Promise<string>((resolve) => {
      execFile(python(), args, { cwd: s.project, encoding: 'utf8', env: { ...process.env, ...served, PYTHONDONTWRITEBYTECODE: '1' }, timeout: 100_000 }, (_error, stdout) => resolve(plain(stdout)))
    })
    expectSafe(site, output)
    return output
  }
  /*
   * A signal has to land on one side of the creation request or the other, whatever the speed of the machine (#1654). So nothing here waits for a time: each
   * side waits for a file the other one writes.
   */
  const received = (): string => join(s.dir, 'creation-received')
  const signalled = (): string => join(s.dir, 'adapter-signalled')
  /** Shell lines that wait until the adapter was signalled. A run that goes wrong leaves nothing behind: they end with the sandbox, or after a minute. */
  const untilSignalled = (): string => `for _ in {1..1200}; do [ -d "${s.dir}" ] && [ ! -e "${signalled()}" ] || break; /bin/sleep 0.05; done`
  /** The site takes the creation request, and its answer is only given back once the adapter was signalled. */
  const holdAnswer = (): void => {
    const curl = readFileSync(join(s.bin, 'curl'), 'utf8')
    const [start, post, answer] = [`'/rest/api/3/project"'`, `'request = "POST"'`, join(s.dir, 'creation-answer')]
    const held = [
      `case "$config" in *${start}*${post}* | *${post}*${start}*)`,
      `  printf '%s\\n' "$config" | "${s.bin}/curl-of-the-site" "$@" > "${answer}"; code=$?`,
      `  : > "${received()}"`,
      `  ${untilSignalled()}`,
      `  cat "${answer}"; exit "$code" ;;`,
      'esac'
    ]
    writeFileSync(
      join(s.bin, 'curl'),
      curl.replace(/^config=.*$/m, (line) => [line, ...held].join('\n'))
    )
  }
  /** The adapter stops between the line that announces the creation and the request, until it was signalled. */
  const holdRequest = (): NodeJS.ProcessEnv => {
    const script = join(s.dir, 'hold-request.sh')
    writeFileSync(script, ['printf() {', '  builtin printf "$@"', `  case "$*" in *'- Create project '*) ${untilSignalled()} ;; esac`, '}', ''].join('\n'))
    return { BASH_ENV: script }
  }
  /** The command writes the file right after it has signalled the adapter. What it shows comes before the signal, so it does not tell. */
  const tellSignalled = (): NodeJS.ProcessEnv => {
    const hook = join(s.dir, 'tell-signalled.cjs')
    const lines = [
      `const { writeFileSync } = require('node:fs')`,
      'const kill = process.kill',
      'process.kill = (pid, signal) => {',
      '  const sent = kill.call(process, pid, signal)',
      `  if (signal === 'SIGTERM') writeFileSync(${JSON.stringify(signalled())}, '')`,
      '  return sent',
      '}',
      ''
    ]
    writeFileSync(hook, lines.join('\n'))
    return { NODE_OPTIONS: `--require "${hook}"` }
  }

  it('at the question: nothing was created', async () => {
    const site = newSite()
    const output = await session(site, [['Create this project in Jira?', '\u0003']])
    expect(output).toContain('Interrupted. Nothing was written.')
    expect(output.trimEnd().split('\n').pop()).toBe('signal 2')
    expect(writesOf(site)).toEqual([])
  })

  it('Ctrl-D at the question is a No: nothing was created', async () => {
    const site = newSite()
    const output = await session(site, [['Create this project in Jira?', '\u0004']])
    expect(output).toContain('The Jira project PROJ was not created.')
    expect(output.trimEnd().split('\n').pop()).toBe('exit 2')
    expect(writesOf(site)).toEqual([])
  })

  it('before the request leaves: nothing is sent, and nothing was created', async () => {
    const site = newSite()
    const output = await session(
      site,
      [
        ['Create this project in Jira?', 'PROJ\r'],
        ['Create project PROJ', '\u0003']
      ],
      { ...holdRequest(), ...tellSignalled() }
    )
    expect(writesOf(site)).toEqual([])
    expect(site.world.projects).toEqual([])
    expect(output).toContain('The Jira project PROJ was not created.')
    expect(output).toContain(`Nothing was created in Jira. ${NOTHING_IN_FOLDER}`)
    expect(output.trimEnd().split('\n').pop()).toBe('exit 1')
  })

  it('while Jira creates the project: its answer is awaited, and the project is named and left', async () => {
    holdAnswer()
    const site = newSite()
    const output = await session(
      site,
      [
        ['Create this project in Jira?', 'PROJ\r'],
        [`file:${received()}`, '\u0003']
      ],
      tellSignalled()
    )
    expect(output).toContain('Interrupted. Waiting for what Jira is answering')
    expect(output).toContain('The Jira project PROJ is in Jira, and the command could not finish it.')
    expect(output).toContain('Do not create another project before.')
    expect(output).toContain(NOTHING_IN_FOLDER)
    expect(output.trimEnd().split('\n').pop()).toBe('exit 1')
    expect(writesOf(site)).toEqual(['POST project'])
    expect(site.world.projects[0].trashed).toBe(false)
  })

  it.each([
    ['Ctrl-C', '\u0003', 'signal 2'],
    ['SIGTERM', 'SIGTERM', 'signal 15']
  ])('%s at the question on a type, once the project is there: it is named, with the command that maps it', async (_name, keys, end) => {
    const site = newSite()
    const output = await session(site, [
      ['Create this project in Jira?', 'PROJ\r'],
      ['sf-task', keys]
    ])
    expect(output.trimEnd().split('\n').pop()).toBe(end)
    expect(output.split('Do not create another one.')).toHaveLength(2)
    expect(output).toContain('Do not create another one.')
    expect(output).toContain(MAP)
    expect(saved().workflow).not.toHaveProperty('jira')
    expect(site.world.projects[0].trashed).toBe(false)
  })

  /** Once the workflow is written, the job of pull requests (#1582). Anything but a typed yes installs nothing, and the workflow stays. */
  it.each([
    ['y', 'y\r', 'exit 0', 'gh secret set ATLASSIAN_API_TOKEN'],
    ['the Enter key', '\r', 'exit 0', 'No job installed'],
    ['Ctrl-D', '\u0004', 'exit 0', 'No job installed'],
    ['Ctrl-C', '\u0003', 'signal 2', 'The workflow is applied, and no job that moves the tickets was installed.']
  ])('%s at the question on the job of pull requests', async (name, keys, end, says) => {
    const output = await session(newSite(), [
      ['Create this project in Jira?', 'PROJ\r'],
      ['sf-task', '\u001b[B\r'],
      ['Install the job', keys]
    ])
    expect(output).toContain('Anybody who can push a branch there can read it.')
    expect(output).toContain(says)
    expect(output.trimEnd().split('\n').pop()).toBe(end)
    expect(saved().workflow).toHaveProperty('jira')
    expect(existsSync(file('.github/workflows/pr-review-sync.yml'))).toBe(name === 'y')
  })

  it('twice: the adapter is killed, and a project may be there', async () => {
    // Nobody tells that the adapter was signalled, so the answer never comes: only the second Ctrl-C ends the wait
    holdAnswer()
    const site = newSite()
    const output = await session(site, [
      ['Create this project in Jira?', 'PROJ\r'],
      [`file:${received()}`, '\u0003'],
      ['Waiting for what Jira', '\u0003']
    ])
    expect(writesOf(site)).toEqual(['POST project'])
    expect(output).toContain('A Jira project PROJ may be there')
    expect(output.trimEnd().split('\n').pop()).toBe('exit 1')
  })
})
