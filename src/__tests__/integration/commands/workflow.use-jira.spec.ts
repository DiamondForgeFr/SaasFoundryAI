import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

import inquirer from 'inquirer'

const mockHome = { dir: join(tmpdir(), `sf-use-jira-home-${process.pid}`) }
jest.mock('inquirer')
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome.dir }))
// Jira cannot be selected before its adapter declares a contract (#1578): lifted here only. The adapter itself is the real one
jest.mock('../../../utils/board-adapter-contract', () => ({ ...jest.requireActual('../../../utils/board-adapter-contract'), boardToolRefusal: jest.fn() }))
jest.mock('../../../utils/workflow-board', () => {
  const actual = jest.requireActual('../../../utils/workflow-board')
  return { ...actual, createProjectBoard: jest.fn(actual.createProjectBoard) }
})

import { workflowCommand } from '../../../commands/workflow'
import { projectMultirepoChildManifest } from '../../../installers/agent-topology'
import type { SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'
import { boardToolRefusal } from '../../../utils/board-adapter-contract'
import { SHIPPED_COMMITLINT_CONFIG } from '../../../workflow/commitlint-config'
import { spawnSync } from '../../helpers/bounded-child'
import { buildSandbox, CLASSIC, expectNoPrivate, manifestOf, removeSandbox, seen, serveSite, siteOf, type Kind, type Preset, type Sandbox, type Site } from '../../helpers/jira-site-stub'

/**
 * `sf workflow use` on a Jira project (#1577, AC-7, and the prompt half of AC-4 and AC-6). The site is the stub of the adapter specs: every display name is
 * French, every untranslated one unlike the logical name, and a write fails the run.
 */
const OLD_URL = 'https://your-domain.atlassian.net/browse/PROJ'
const TEMPLATE: Record<Preset, string> = { solo: 'solo', team: 'saasfoundry' }
const NOTHING = 'Nothing was written.'
const mapping = (preset: Preset) => manifestOf(preset).workflow.jira!
const mockedPrompt = inquirer.prompt as unknown as jest.Mock

interface Question {
  name: string
  message: string
  default?: unknown
  choices?: { name: string; value: string }[]
}

let s: Sandbox
let env: NodeJS.ProcessEnv
let cwd: string
let exitCode: typeof process.exitCode
let isTTY: boolean
let spies: jest.SpyInstance[]
let out: string[]
let err: string[]
let questions: Question[]

const at = (file: string): string => join(s.project, file)
const read = (file: string): string => readFileSync(at(file), 'utf8')
const saved = (): SaaSFoundryManifest => JSON.parse(read('.saasfoundry.json'))
const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '')
const said = (): string => plain([...out, ...err].join('\n'))
const onTerminal = (value: boolean): void => void Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true })
const write = (file: string, content: string): void => {
  mkdirSync(join(at(file), '..'), { recursive: true })
  writeFileSync(at(file), content)
}

/** Every file of the project, of the home and of the temporary folder. */
function everything(): Record<string, string> {
  return Object.fromEntries(
    [...['project', 'home', 'tmp'].map((folder) => join(s.dir, folder)), mockHome.dir].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((file) => [relative(s.dir, file), readFileSync(file, 'latin1')])
    )
  )
}

function projectWith(workflow: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): void {
  const manifest = {
    version: '1.6.0',
    structure: 'cli',
    projectName: 'acme',
    mainBranch: 'main',
    workflow: {
      tool: 'jira',
      workingBranch: 'develop',
      prTargetBranch: 'develop',
      releaseBranch: 'main',
      commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] },
      ...workflow
    },
    ...rest
  }
  write('.saasfoundry.json', JSON.stringify(manifest, null, 2))
  const board = workflow.projectUrl === undefined ? '' : `- **Project URL**: ${String(workflow.projectUrl)}\n`
  write('AGENTS.md', `# acme\n\n## Workflow System\n\n- **Tool**: GitHub Projects\n${board}\n## Next\n`)
  write('commitlint.config.mjs', readFileSync(SHIPPED_COMMITLINT_CONFIG, 'utf8'))
}
const mappingFile = (content: unknown): string => {
  const file = join(s.dir, 'home/mapping.json')
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}

/** Runs the command on the site, and checks what holds for every run: no private value anywhere, no write in Jira, nothing left in the temporary folder. */
async function use(site: Site, args: string[], credentials: Record<string, string> = CLASSIC): Promise<{ code: number; requests: string[] }> {
  Object.assign(process.env, await serveSite(s, site, credentials))
  out = []
  err = []
  process.exitCode = undefined
  let code = 0
  await workflowCommand('use', ...args).catch((error: Error) => {
    const exit = /^process\.exit\((\d+)\)$/.exec(error.message)
    if (!exit) throw error
    code = Number(exit[1])
  })
  expect(readdirSync(join(s.dir, 'tmp'))).toEqual([])
  expectNoPrivate(said())
  expectNoPrivate(Object.values(everything()).join('\n'))
  expect(read('.saasfoundry.json')).not.toContain('atlassian.net')
  return { code: code || Number(process.exitCode ?? 0), requests: seen(s).requests }
}

/** A run that has to stop, and to change no file. */
async function refused(site: Site, args: string[], credentials?: Record<string, string>): Promise<{ code: number; requests: string[] }> {
  const before = everything()
  const run = await use(site, args, credentials)
  expect(everything()).toEqual(before)
  return run
}

/** Answers each list by the name it is about, and each confirmation with yes unless told otherwise. */
function answering(picks: Record<string, string>, confirms: Record<string, boolean | string> = {}): void {
  mockedPrompt.mockImplementation(async ([question]: Question[]) => {
    questions.push(question)
    if (question.name !== 'id') return { [question.name]: confirms[question.name] ?? true }
    const name = /(?:for|of the) (.+?)(?: \(proposed: the selected one\))?:$/.exec(question.message)![1]
    if (!(name in picks)) throw new Error(`no answer for ${name}`)
    expect(question.choices!.map(({ value }) => value)).toContain(picks[name])
    return { id: picks[name] }
  })
}
const picksOf = (preset: Preset): Record<string, string> => ({
  ...Object.fromEntries(Object.entries({ ...mapping(preset).statuses, ...mapping(preset).types }).map(([name, { id }]) => [name, id])),
  'sub-tasks': mapping(preset).subtaskType.id
})
const questionOf = (name: string): Question | undefined => questions.find(({ message }) => message.includes(` ${name}`))

beforeEach(async () => {
  s = await buildSandbox()
  mkdirSync(mockHome.dir, { recursive: true })
  env = { ...process.env }
  for (const key of Object.keys(process.env)) if (/^(ATLASSIAN|JIRA|SF_WORKFLOW)_|_proxy$/i.test(key)) delete process.env[key]
  cwd = process.cwd()
  exitCode = process.exitCode
  isTTY = process.stdin.isTTY
  process.chdir(s.project)
  onTerminal(false)
  questions = []
  mockedPrompt.mockReset().mockImplementation(async () => {
    throw new Error('nothing may be asked')
  })
  jest.mocked(boardToolRefusal).mockReturnValue(undefined)
  out = []
  err = []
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
  onTerminal(isTTY)
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
  rmSync(mockHome.dir, { recursive: true, force: true })
  await removeSandbox(s)
})

const EACH_SITE: [Kind, Preset][] = [
  ['team-managed', 'solo'],
  ['team-managed', 'team'],
  ['company-managed', 'solo'],
  ['company-managed', 'team']
]

describe('on a terminal', () => {
  beforeEach(() => onTerminal(true))

  it.each(EACH_SITE)('maps a French %s project to the %s preset, checks it, and writes the key and the mapping', async (kind, preset) => {
    projectWith({ projectUrl: OLD_URL })
    answering({ ...picksOf(preset), 'sf-spike': '' }, { projectKey: 'PROJ' })
    const { code, requests } = await use(siteOf(kind, preset), [TEMPLATE[preset]])

    expect(said()).toContain('0 failed')
    expect(code).toBe(0)
    const { workflow } = saved()
    expect(workflow).toMatchObject({ tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description' }, releaseBranch: 'main' })
    expect(workflow).not.toHaveProperty('projectUrl')
    expect([read('AGENTS.md'), read('.saasfoundry.json'), said()].join('\n')).not.toMatch(/your-domain|FakeOrg/)
    // AC-4: the ids, with the untranslated names, and no name of a type
    const names = Object.fromEntries(siteOf(kind, preset).statuses.map(({ id, rawName }) => [id, rawName]))
    expect(workflow?.jira).toEqual({ ...mapping(preset), statuses: Object.fromEntries(Object.entries(mapping(preset).statuses).map(([name, { id }]) => [name, { id, name: names[id] }])) })
    expect(requests.length).toBeGreaterThan(0)
    expect(questions[0]).toMatchObject({ name: 'projectKey', default: 'PROJ' })
    expect(questions.map(({ message }) => message).join('\n')).not.toMatch(/site|email|token|domain/i)
  })

  it('proposes what the levels and the categories settle, and selects no status where several fit', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    answering({ ...picksOf('solo'), 'sf-spike': '' })
    expect((await use(siteOf('team-managed', 'solo'), ['solo'])).code).toBe(0)
    expect(questionOf('sf-epic')).toMatchObject({ default: '10010', message: expect.stringContaining('proposed') })
    expect(questionOf('Backlog')?.default).toBe('10001')
    expect(questionOf('Done')?.default).toBe('10007')
    expect(questionOf('In Progress')?.default).toBe('')
    expect(questionOf('In Progress')?.choices?.map(({ value }) => value)).toEqual(['', '10003', '10004', '10006'])
    expect(questionOf('In Progress')?.choices?.[1].name).toContain('"Doing" (10003)')
    // The key is in the manifest: it is not asked again
    expect(questions.map(({ name }) => name)).not.toContain('projectKey')
  })

  it('lets several types share one Jira type, and offers no used one to sf-epic (AC-6)', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    answering({ ...picksOf('solo'), 'sf-issue': '10012', 'sf-spike': '10013' })
    expect((await use(siteOf('team-managed', 'solo'), ['solo'])).code).toBe(0)
    expect(saved().workflow?.jira?.types).toEqual({ 'sf-epic': { id: '10010' }, 'sf-story': { id: '10011' }, 'sf-task': { id: '10012' }, 'sf-issue': { id: '10012' }, 'sf-spike': { id: '10013' } })
    expect(questionOf('sf-epic')?.choices?.map(({ value }) => value)).toEqual(['10010'])
  })

  it('shows the whole mapping before it asks to go on, and writes nothing on No', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    answering({ ...picksOf('solo'), 'sf-spike': '' }, { apply: false })
    const { code } = await refused(siteOf('team-managed', 'solo'), ['solo'])
    expect(code).toBe(2)
    expect(said()).toContain('status "In Progress": "Doing" (10003)')
    expect(said()).toContain('type "sf-spike": none, so no ticket of this type can be created')
    expect(said()).toContain('The mapping was not confirmed.')
    expect(said()).not.toContain('Checking the mapping')
  })

  it('keeps the ids of the manifest and asks for the new statuses only, from Solo to Team', async () => {
    projectWith({ ...manifestOf('solo').workflow })
    answering({ Ready: '10002', 'Human Testing': '10005', 'sf-spike': '' })
    const { code } = await use(siteOf('company-managed', 'team'), ['saasfoundry'])
    expect(code).toBe(0)
    expect(questions.map(({ name }) => name)).toEqual(['keep', 'id', 'id', 'apply'])
    expect(Object.keys(saved().workflow?.jira?.statuses ?? {})).toEqual(Object.keys(mapping('team').statuses))
  })

  it('takes nothing from the mapping of another project', async () => {
    projectWith({ ...manifestOf('solo').workflow, ticketKey: { style: 'key', projectKey: 'OLD' } })
    answering({ ...picksOf('solo'), 'sf-spike': '' })
    expect((await use(siteOf('team-managed', 'solo'), ['solo', '--project-key', 'PROJ'])).code).toBe(0)
    expect(questions.map(({ name }) => name)).not.toContain('keep')
    expect(questionOf('sf-story')?.default).toBe('')
    expect(saved().workflow?.ticketKey).toEqual({ style: 'key', projectKey: 'PROJ' })
  })

  it('stops at a type or a status the project cannot give', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    answering({ ...picksOf('solo'), 'sf-spike': '' })
    const noEpic = siteOf('team-managed', 'solo')
    noEpic.types = noEpic.types.filter(({ level }) => level !== 1)
    expect((await refused(noEpic, ['solo'])).code).toBe(2)
    expect(said()).toContain('Jira has nothing to give to type "sf-epic".')

    const short = siteOf('team-managed', 'solo')
    short.workflows.main.statuses = short.workflows.main.statuses.filter((id) => id !== '10006')
    short.workflows.main.transitions = short.workflows.main.transitions.filter(({ to }) => to !== '10006')
    expect((await refused(short, ['solo'])).code).toBe(2)
    expect(said()).toContain('Jira has nothing to give to status "In Review".')
  })
})

describe('without a terminal', () => {
  it.each(EACH_SITE)('takes the key and a file for a %s project and the %s preset, and asks nothing', async (kind, preset) => {
    projectWith()
    const { code } = await use(siteOf(kind, preset), [TEMPLATE[preset], '--project-key', 'PROJ', `--mapping=${mappingFile(mapping(preset))}`])
    expect(said()).toContain('0 failed')
    expect(code).toBe(0)
    expect(saved().workflow).toMatchObject({ ticketKey: { style: 'key', projectKey: 'PROJ' }, jira: mapping(preset) })
  })

  it('uses the mapping of the manifest again, without the statuses the new preset has not, from Team to Solo', async () => {
    projectWith({ ...manifestOf('team').workflow })
    expect((await use(siteOf('team-managed', 'solo'), ['solo'])).code).toBe(0)
    expect(saved().workflow?.jira).toEqual(mapping('solo'))
  })

  it('writes nothing without a mapping, and gives the block, the choices and the command to run', async () => {
    projectWith()
    expect((await refused(siteOf('team-managed', 'solo'), ['solo', '--project-key', 'PROJ'])).code).toBe(2)
    const block = JSON.parse(plain(out.join('\n')))
    expect(block.statuses).toEqual({ Backlog: { id: '10001', name: 'Wishes' }, 'In Progress': { id: '' }, 'AI Testing': { id: '' }, 'In Review': { id: '' }, Done: { id: '10007', name: 'Closed' } })
    const text = plain(err.join('\n'))
    expect(text).toContain('status "In Progress": "Doing" (10003)')
    expect(text).toContain('Proposed, to confirm:')
    expect(text).toContain('sf workflow use solo --project-key PROJ --mapping <file>')
    expect(text).toContain(NOTHING)

    // The block with its empty ids is refused too: nothing is confirmed by passing it back
    expect((await refused(siteOf('team-managed', 'solo'), ['solo', '--project-key', 'PROJ', '--mapping', mappingFile(block)])).code).toBe(2)
  })

  it('says that the key is missing, names the one of the old URL, and does not take it', async () => {
    const said2 = async (workflow: Record<string, unknown>): Promise<string> => {
      projectWith(workflow)
      const before = everything()
      Object.assign(process.env, await serveSite(s, siteOf('team-managed', 'solo')))
      out = []
      err = []
      await workflowCommand('use', 'solo')
      expect(process.exitCode).toBe(2)
      expect(everything()).toEqual(before)
      expect(seen(s).requests).toEqual([])
      return said()
    }
    expect(await said2({})).toContain('Pass it with --project-key <KEY>.')
    const text = await said2({ projectUrl: OLD_URL })
    expect(text).toContain('The manifest names PROJ in the URL it still holds.')
    expect(text).not.toMatch(/your-domain|atlassian/)
  })

  const twice = { ...mapping('solo'), statuses: { ...mapping('solo').statuses, 'AI Testing': { id: '10003' } } }
  const without = (part: 'statuses' | 'types', name: string) => ({ ...mapping('solo'), [part]: Object.fromEntries(Object.entries(mapping('solo')[part]).filter(([key]) => key !== name)) })
  it.each<[string, unknown, RegExp]>([
    ['one Jira status for two statuses', twice, /In Progress[\s\S]*AI Testing|AI Testing[\s\S]*In Progress/],
    ['a status with none', without('statuses', 'In Review'), /In Review/],
    ['a type that must be mapped', without('types', 'sf-task'), /sf-task/],
    ['a key that is not in the mapping', { ...mapping('solo'), site: 'your-domain.atlassian.net' }, /The Jira mapping does not hold/],
    ['a file that is not JSON', '{ your-domain.atlassian.net', /--mapping: the file is not valid JSON/],
    ['a file that holds a number', 4, /The Jira mapping does not hold/],
    ['a file that holds null', null, /Jira mapping/]
  ])('refuses %s before it reads Jira, and quotes nothing of the file', async (_name, content, message) => {
    projectWith()
    const { code, requests } = await refused(siteOf('team-managed', 'solo'), ['solo', '--project-key', 'PROJ', '--mapping', mappingFile(content)])
    expect(code).toBe(2)
    expect(said()).toMatch(message)
    expect(said()).not.toContain('your-domain')
    expect(requests).toEqual([])
  })

  it('refuses a file that is not there, a key that is none, and repeats neither', async () => {
    projectWith()
    const site = siteOf('team-managed', 'solo')
    expect((await refused(site, ['solo', '--project-key', 'PROJ', '--mapping', '/nowhere/dev@example.org.json'])).code).toBe(2)
    expect(said()).toContain('could not be read (ENOENT)')
    expect(said()).not.toContain('example.org')
    for (const key of ['https://your-domain.atlassian.net/browse/PROJ', 'proj-1', 'ATATT3XFFGF0ABCDEF']) {
      expect((await refused(site, ['solo', `--project-key=${key}`])).code).toBe(2)
      expect(said()).toContain('this is not a project key')
      expect(said()).not.toContain(key)
    }
  })
})

describe('a check that does not pass leaves the project as it was', () => {
  const withMapping = (content: unknown = mapping('solo')): string[] => ['solo', '--project-key', 'PROJ', '--mapping', mappingFile(content)]

  it('when Jira fails it: the check, its remediation and the command are named', async () => {
    projectWith()
    const site = siteOf('company-managed', 'solo')
    site.workflows.main.transitions = site.workflows.main.transitions.filter(({ to }) => to !== '10006')
    const { code, requests } = await refused(site, withMapping())
    expect(code).toBe(2)
    expect(requests.length).toBeGreaterThan(0)
    expect(said()).toMatch(/fail {2}\S+/)
    expect(said()).toContain('->')
    expect(said()).toContain('cannot carry this workflow yet')
    expect(said()).toContain(NOTHING)
  })

  it('gives back what was chosen on a terminal, so that it is not chosen twice', async () => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    onTerminal(true)
    answering({ ...picksOf('solo'), 'sf-spike': '' })
    const site = siteOf('team-managed', 'solo')
    site.permissions.ADD_COMMENTS = false
    expect((await refused(site, ['solo'])).code).toBe(2)
    expect(said()).toContain('The mapping, to put in a file:')
    expect(said()).toContain('"id": "10003"')
  })

  it.each<[string, number, Record<string, string>]>([
    ['a refused token', 401, CLASSIC],
    ['a rate limit that lasts', 429, CLASSIC],
    ['no credential', 200, {}]
  ])('on %s', async (_name, status, credentials) => {
    projectWith()
    const site = siteOf('team-managed', 'solo')
    if (status !== 200) site.answers = { 'GET ': status, 'POST ': status }
    const { code } = await refused(site, withMapping(), credentials)
    expect(said()).toContain(NOTHING)
    expect(code).toBe(1)
  })

  it('when the adapter is killed', async () => {
    projectWith()
    const site = siteOf('team-managed', 'solo')
    const args = withMapping()
    writeFileSync(join(s.bin, 'curl'), '#!/bin/bash\nkill -9 0\n')
    const { code } = await refused(site, args)
    expect(code).toBe(1)
    expect(said()).toContain('The Jira project could not be checked.')
    expect(said()).toContain('stopped before its end')
  })

  it('when the manifest changed during the check: what was checked is no longer what would be written', async () => {
    projectWith()
    const args = withMapping()
    const changed = JSON.stringify({ ...saved(), skillsAccounts: { jira: 'other' } })
    writeFileSync(join(s.dir, 'changed.json'), changed)
    const curl = readFileSync(join(s.bin, 'curl'), 'utf8')
    writeFileSync(join(s.bin, 'curl'), curl.replace('#!/bin/bash\n', `#!/bin/bash\ncp "${s.dir}/changed.json" "${s.project}/.saasfoundry.json"\n`))
    const agents = read('AGENTS.md')
    expect((await use(siteOf('team-managed', 'solo'), args)).code).toBe(2)
    expect(said()).toContain('changed while the Jira project was being checked')
    expect(read('.saasfoundry.json')).toBe(changed)
    expect(read('AGENTS.md')).toBe(agents)
  })

  /** The built command, with the refusal of Jira lifted as the mock does here. */
  const wrapper = (): string => {
    const root = join(__dirname, '../../../..')
    const file = join(s.dir, 'sf-with-jira.js')
    writeFileSync(
      file,
      [
        `require('fs').writeFileSync(${JSON.stringify(join(s.dir, 'pid'))}, String(process.pid))`,
        `require(${JSON.stringify(join(root, 'dist/utils/board-adapter-contract.js'))}).boardToolRefusal = () => undefined`,
        `require(${JSON.stringify(join(root, 'bin/sf.js'))})`
      ].join('\n')
    )
    return file
  }

  it.each(['INT', 'TERM', 'HUP'])('on SIG%s while the adapter reads Jira, which stops with the command', async (signal) => {
    projectWith()
    const args = withMapping()
    Object.assign(process.env, await serveSite(s, siteOf('team-managed', 'solo')))
    writeFileSync(join(s.bin, 'curl'), `#!/bin/bash\nls "${s.dir}/tmp" > "${s.dir}/during"\nkill -${signal} "$(cat "${s.dir}/pid")"\n/bin/sleep 2\ntouch "${s.dir}/still-running"\n`)
    const before = everything()
    const run = spawnSync(process.execPath, [wrapper(), 'workflow', 'use', ...args], { cwd: s.project, encoding: 'utf8', env: process.env })
    expect(readFileSync(join(s.dir, 'during'), 'utf8')).toMatch(/^sf-jira-candidate-/)
    expect(run.signal).toBe(`SIG${signal}`)
    expect(run.stderr).toContain(`Interrupted. ${NOTHING}`)
    expect(everything()).toEqual(before)
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(existsSync(join(s.dir, 'still-running'))).toBe(false)
  })

  it.each([
    ['Ctrl-C', '\u0003'],
    ['a signal from elsewhere', 'SIGINT']
  ])('at %s in the middle of the questions', async (_name, keys) => {
    projectWith({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
    Object.assign(process.env, await serveSite(s, siteOf('team-managed', 'solo')))
    const before = everything()
    const steps = JSON.stringify([
      ['issue type for sf-epic', '\r'],
      ['issue type for sf-story', keys]
    ])
    const args = [join(__dirname, '../../helpers/pty-session.py'), steps, process.execPath, wrapper(), 'workflow', 'use', 'solo']
    const python = spawnSync('/usr/bin/which', ['python3'], { encoding: 'utf8', env }).stdout.trim()
    const output = spawnSync(python, args, { cwd: s.project, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }).stdout
    expect(output).toContain(`Interrupted. ${NOTHING}`)
    expect(output.trimEnd().split('\n').pop()).toBe('signal 2')
    expectNoPrivate(output)
    expect(everything()).toEqual(before)
  })
})

describe('a change of tool', () => {
  const template = (tool: string): void => {
    const folder = join(mockHome.dir, '.claude/workflows')
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, `with-${tool}.json`),
      JSON.stringify({ name: `With ${tool}`, tool, statuses: manifestOf('solo').workflow.statuses, workingBranch: 'develop', prTargetBranch: 'develop' })
    )
  }

  it('from GitHub Projects to Jira: the key, the commit check, the instructions, the types and the adapter follow', async () => {
    projectWith(
      { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9' },
      { structure: 'monorepo', fileHashes: { '.claude/skills/sf-workflow/SKILL.md': 'x', 'commitlint.config.mjs': hashFileContent(readFileSync(SHIPPED_COMMITLINT_CONFIG)) } }
    )
    rmSync(at('.claude/skills/sf-tool-jira'), { recursive: true })
    template('jira')
    const { code } = await use(siteOf('team-managed', 'solo'), ['with-jira', '--project-key', 'PROJ', '--mapping', mappingFile(mapping('solo'))])
    expect(code).toBe(0)
    const { workflow, fileHashes } = saved()
    expect(workflow).toMatchObject({ tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' }, jira: mapping('solo') })
    expect(workflow).not.toHaveProperty('projectUrl')
    expect([read('AGENTS.md'), read('.saasfoundry.json'), said()].join('\n')).not.toMatch(/your-domain|FakeOrg/)
    expect(workflow?.issueTypes?.map(({ name }) => name)).toEqual(['sf-epic', 'sf-story', 'sf-task', 'sf-issue', 'sf-spike'])
    expect(read('commitlint.config.mjs')).toContain('PROJ')
    expect(read('AGENTS.md')).toContain('- **Tool**: jira\n- **Project Key**: PROJ\n')
    expect(existsSync(at('.claude/skills/sf-tool-jira/jira-cli.sh'))).toBe(true)
    expect(fileHashes).toHaveProperty(['.claude/skills/sf-tool-jira/jira-cli.sh'])
  })

  it('from Jira to GitHub Projects: the mapping and the key go, and Jira is not read', async () => {
    projectWith({ ...manifestOf('solo').workflow })
    template('github-projects')
    const { code, requests } = await use(siteOf('team-managed', 'solo'), ['with-github-projects'])
    expect(code).toBe(0)
    expect(requests).toEqual([])
    expect(saved().workflow).not.toHaveProperty('jira')
    expect(saved().workflow).not.toHaveProperty('ticketKey')
  })

  it('refuses the options of Jira for another tool, before a board can be created', async () => {
    projectWith({ tool: 'github-projects' })
    for (const flags of [
      ['--project-key', 'PROJ'],
      ['--mapping', 'file.json'],
      ['--create-board', '--project-key=PROJ']
    ]) {
      const { code, requests } = await refused(siteOf('team-managed', 'solo'), ['solo', ...flags])
      expect(code).toBe(1)
      expect(said()).toContain('--project-key and --mapping set up a Jira project, and this workflow uses github-projects.')
      expect(requests).toEqual([])
    }
  })

  it('shows neither the value of an unknown option nor an argument that can be private', async () => {
    projectWith()
    const site = siteOf('team-managed', 'solo')
    expect((await refused(site, ['solo', '--token=dummy-token-not-a-secret'])).code).toBe(1)
    expect(said()).toContain('Unknown option for `sf workflow use`: --token')
    expect((await refused(site, ['solo', 'dev@example.com'])).code).toBe(1)
    expect((await refused(site, ['solo', '--mapping'])).code).toBe(1)
  })
})

it('a multirepo project: the apps get the key and the mapping of the root, and an app is sent to the root', async () => {
  projectWith({}, { structure: 'multirepo', modules: { harness: { version: 1, managed: true }, advancedSkills: [] } })
  for (const app of ['api', 'web'] as const) write(`apps/acme-${app}/.saasfoundry.json`, JSON.stringify(projectMultirepoChildManifest(saved(), app), null, 2))
  const args = ['solo', '--project-key', 'PROJ', '--mapping', mappingFile(mapping('solo'))]
  expect((await use(siteOf('team-managed', 'solo'), args)).code).toBe(0)
  for (const app of ['api', 'web']) {
    expect(JSON.parse(read(`apps/acme-${app}/.saasfoundry.json`)).workflow).toMatchObject({ ticketKey: { style: 'key', projectKey: 'PROJ' }, jira: mapping('solo') })
  }

  process.chdir(at('apps/acme-api'))
  const { code, requests } = await refused(siteOf('team-managed', 'solo'), args)
  expect(code).toBe(2)
  expect(said()).toContain('Run the command in the project root')
  expect(requests).toEqual([])
})
