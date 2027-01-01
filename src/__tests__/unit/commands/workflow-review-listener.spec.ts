import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'

import inquirer from 'inquirer'

jest.mock('inquirer')

import { formerTools, settleJiraListener, settleOtherListener } from '../../../commands/workflow-review-listener'
import type { SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'

/** What `sf workflow use` does with the job that moves tickets on pull request events (#1582): each row of its table, in one repository and in several. */
const ROOT = resolve(__dirname, '../../../..')
const template = (name: string): string => readFileSync(join(ROOT, 'scaffolds/skills-templates/workflow/github', name), 'utf8')
const GITHUB = template('pr-review-sync.yml')
const JIRA = template('pr-review-sync.jira.yml')
const FORMER = readFileSync(join(ROOT, 'src/__tests__/fixtures/review-listener/pr-review-sync.v1.5.0.yml.fixture'), 'utf8')
const EDITED_GITHUB = `${GITHUB}# mine\n`
const EDITED_JIRA = JIRA.replace('ubuntu-latest', 'self-hosted')
const LISTENER = '.github/workflows/pr-review-sync.yml'
const SIDECAR = `${LISTENER}.saasfoundry.new`
const WARNING = 'moves tickets on GitHub Projects only, and does not sign in to Jira: it will fail on each pull request'
const RISK = 'Anybody who can push a branch there can read it.'
const SECRETS = 'gh secret set ATLASSIAN_API_TOKEN'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock
let dir: string
let out: string[]
let spies: jest.SpyInstance[]
const said = (): string => out.join('\n').replace(/\u001b\[[0-9;]*m/g, '')
const write = (file: string, content: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true })
  writeFileSync(join(dir, file), content)
}
const read = (file: string): string | undefined => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : undefined)
const manifest = (folder = ''): SaaSFoundryManifest => JSON.parse(read(join(folder, '.saasfoundry.json'))!)

function project(tool: string, structure: 'cli' | 'monorepo' | 'multirepo' = 'cli', rest: Record<string, unknown> = {}): void {
  write('.saasfoundry.json', JSON.stringify({ version: '1.6.0', structure, projectName: 'acme', workflow: { tool }, ...rest }))
  if (structure === 'multirepo') for (const app of ['api', 'web']) appOn(app, tool)
}
function appOn(app: string, tool: string): void {
  write(`apps/acme-${app}/.saasfoundry.json`, JSON.stringify({ version: '1.6.0', structure: 'cli', projectName: `acme-${app}`, workflow: { tool } }))
  mkdirSync(join(dir, `apps/acme-${app}/.claude/skills/sf-workflow`), { recursive: true })
}
type Who = 'yes' | 'no' | 'nobody' | 'option'
async function onJira(who: Who): Promise<void> {
  out = []
  mockedPrompt.mockReset()
  if (who === 'yes' || who === 'no') {
    mockedPrompt.mockImplementation(async ([question]: { name: string; default: unknown; type: string }[]) => {
      // The risk is read before the question, whose answer by default is No
      expect(said()).toContain(RISK)
      expect(said()).toContain('A classic token opens everything its owner can do in Jira and Confluence')
      expect(question).toMatchObject({ type: 'confirm', name: 'prListener', default: false })
      return { prListener: who === 'yes' }
    })
  } else mockedPrompt.mockRejectedValue(new Error('nothing may be asked'))
  await settleJiraListener({ root: dir, manifest: manifest(), templateName: 'solo', requested: who === 'option', personThere: who !== 'nobody' })
}
const asked = (): number => mockedPrompt.mock.calls.length

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-settle-listener-')))
  out = []
  spies = (['log', 'error'] as const).map((method) => jest.spyOn(console, method).mockImplementation((...parts) => void out.push(parts.join(' '))))
})
afterEach(() => {
  process.exitCode = undefined
  for (const spy of spies) spy.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

describe('a project that is on Jira now', () => {
  type Row = [string, string | undefined, Who, { file: string | undefined; sidecar?: string; says: string[]; not?: string[] }]
  it.each<Row>([
    ['no job', undefined, 'yes', { file: JIRA, says: [SECRETS, `${LISTENER} written`] }],
    ['no job', undefined, 'no', { file: undefined, says: ['No job installed'], not: [SECRETS] }],
    ['no job', undefined, 'nobody', { file: undefined, says: ['sf workflow use solo --pr-listener', 'only when the developer said yes'], not: [SECRETS, WARNING] }],
    ['no job', undefined, 'option', { file: JIRA, says: [RISK, SECRETS] }],
    ['the job of GitHub, untouched', GITHUB, 'yes', { file: JIRA, says: ['Yes replaces it, No removes it', `${LISTENER} replaced`, SECRETS], not: [WARNING] }],
    ['the job of GitHub, untouched', GITHUB, 'no', { file: undefined, says: [`${LISTENER} removed`], not: [WARNING, SECRETS] }],
    ['the job of GitHub, untouched', GITHUB, 'nobody', { file: GITHUB, says: [WARNING, 'Remove that file yourself', '--pr-listener'] }],
    ['the job of GitHub, untouched', GITHUB, 'option', { file: JIRA, says: [RISK, SECRETS] }],
    ['the one of release 1.5.0', FORMER, 'yes', { file: JIRA, says: [SECRETS] }],
    ['the one of release 1.5.0', FORMER, 'no', { file: undefined, says: ['removed'] }],
    ['an edited one', EDITED_GITHUB, 'yes', { file: EDITED_GITHUB, sidecar: JIRA, says: ['holds your edits, so it is kept', SECRETS] }],
    ['an edited one', EDITED_GITHUB, 'no', { file: EDITED_GITHUB, says: [WARNING] }],
    ['an edited one', EDITED_GITHUB, 'nobody', { file: EDITED_GITHUB, says: [WARNING] }],
    ['an edited one', EDITED_GITHUB, 'option', { file: EDITED_GITHUB, sidecar: JIRA, says: ['holds your edits, so it is kept'] }],
    // Not the bytes we shipped: the end of its lines is enough
    ['one with other line ends', GITHUB.replaceAll('\n', '\r\n'), 'no', { file: GITHUB.replaceAll('\n', '\r\n'), says: [WARNING] }],
    ['one that names the Jira token in a comment', `${GITHUB}# secrets.ATLASSIAN_API_TOKEN\n`, 'nobody', { file: `${GITHUB}# secrets.ATLASSIAN_API_TOKEN\n`, says: [WARNING] }]
  ])('%s (%#), answered by %s', async (_name, before, who, { file, sidecar, says, not = [] }) => {
    project('jira')
    if (before !== undefined) write(LISTENER, before)
    await onJira(who as Who)
    expect(read(LISTENER)).toBe(file)
    expect(read(SIDECAR)).toBe(sidecar)
    for (const text of says) expect(said()).toContain(text)
    for (const text of not) expect(said()).not.toContain(text)
    expect(asked()).toBe(who === 'yes' || who === 'no' ? 1 : 0)
  })

  it.each([
    ['ours', JIRA],
    ['edited', EDITED_JIRA]
  ])('is not asked again with the Jira job in place (%s), and hears no warning', async (_name, content) => {
    project('jira')
    write(LISTENER, content)
    await onJira('nobody')
    expect(out).toEqual([])
    mockedPrompt.mockRejectedValue(new Error('nothing may be asked'))
    await settleJiraListener({ root: dir, manifest: manifest(), templateName: 'solo', requested: false, personThere: true })
    expect([asked(), read(LISTENER)]).toEqual([0, content])
    await onJira('option')
    expect(read(LISTENER)).toBe(content)
    expect(read(SIDECAR)).toBeUndefined()
  })

  it('is asked again after a No, which is recorded nowhere', async () => {
    project('jira')
    const before = read('.saasfoundry.json')
    await onJira('no')
    expect(read('.saasfoundry.json')).toBe(before)
    await onJira('yes')
    expect(read(LISTENER)).toBe(JIRA)
  })

  it.each([true, false])('keeps an edit made while the question waits (answer: %s)', async (prListener) => {
    project('jira')
    write(LISTENER, GITHUB)
    mockedPrompt.mockReset()
    mockedPrompt.mockImplementation(async () => (write(LISTENER, EDITED_GITHUB), { prListener }))
    await settleJiraListener({ root: dir, manifest: manifest(), templateName: 'solo', requested: false, personThere: true })
    expect([asked(), read(LISTENER)]).toEqual([1, EDITED_GITHUB])
  })

  it('never replaces a proposal that is under way', async () => {
    project('jira')
    write(LISTENER, EDITED_GITHUB)
    write(SIDECAR, 'half merged\n')
    await onJira('yes')
    expect([read(LISTENER), read(SIDECAR)]).toEqual([EDITED_GITHUB, 'half merged\n'])
    expect(said()).toContain('is there already, with other content')
    expect(said()).not.toContain(SECRETS)
    expect(process.exitCode).toBe(1)
  })

  it.each<[string, (elsewhere: string) => void]>([
    ['.github', (elsewhere) => symlinkSync(elsewhere, join(dir, '.github'))],
    ['the file', (elsewhere) => (mkdirSync(join(dir, '.github/workflows'), { recursive: true }), symlinkSync(join(elsewhere, 'workflows/pr-review-sync.yml'), join(dir, LISTENER)))],
    ['a second name of the file', (elsewhere) => (mkdirSync(join(dir, '.github/workflows'), { recursive: true }), linkSync(join(elsewhere, 'workflows/pr-review-sync.yml'), join(dir, LISTENER)))]
  ])('touches nothing through a link (%s)', async (_name, link) => {
    project('jira')
    write('elsewhere/workflows/pr-review-sync.yml', GITHUB)
    link(join(dir, 'elsewhere'))
    for (const who of ['yes', 'no', 'option', 'nobody'] as const) {
      await onJira(who)
      expect(read('elsewhere/workflows/pr-review-sync.yml')).toBe(GITHUB)
      expect(said()).toContain(who === 'yes' || who === 'option' ? 'was not written: a link' : `${LISTENER} is reached through a link, so it was neither read nor changed`)
      // It can be the one of Jira
      expect(said()).not.toContain(WARNING)
    }
  })

  it('asks for no secret on a command line', async () => {
    project('jira')
    await onJira('yes')
    // Nor with a comment behind it: zsh on a terminal takes `#` for a word of the command
    const commands = ['ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_CLOUD_ID', 'ATLASSIAN_SITE'].map((name) => `gh secret set ${name}`)
    const lines = (text: string): string[] => text.split('\n').filter((line) => line.includes('gh secret set'))
    expect(lines(said())).toEqual(commands.map((command) => `  ${command}`))
    for (const locale of ['docs', 'docs/fr']) expect(lines(readFileSync(join(ROOT, locale, 'skills/tool-skills.md'), 'utf8')).map((line) => line.trim())).toEqual(commands)
  })

  it('forgets the baseline of the GitHub job, or `sf update` would remove the Jira one as a file its template dropped', async () => {
    for (const who of ['yes', 'no'] as const) {
      project('jira', 'cli', { fileHashes: { [LISTENER]: hashFileContent(GITHUB), 'AGENTS.md': 'x' } })
      write(LISTENER, GITHUB)
      await onJira(who)
      expect(manifest().fileHashes).toEqual({ 'AGENTS.md': 'x' })
    }
  })
})

describe('a multirepo project that is on Jira now', () => {
  const [API, WEB] = ['api', 'web'].map((app) => `apps/acme-${app}/${LISTENER}`)

  it('gets the job in each repository, and says where the secrets go', async () => {
    project('jira', 'multirepo')
    write(LISTENER, GITHUB)
    write(API, GITHUB)
    write(WEB, EDITED_GITHUB)
    await onJira('yes')
    expect([read(LISTENER), read(API), read(WEB), read(`${WEB}.saasfoundry.new`)]).toEqual([JIRA, JIRA, EDITED_GITHUB, JIRA])
    expect(said()).toContain('in each of these repositories: the project root, apps/acme-api, apps/acme-web')
  })

  it('leaves an app that does not follow yet, and asks again for it once it does', async () => {
    project('jira', 'multirepo')
    appOn('web', 'github-projects')
    for (const file of [LISTENER, API, WEB]) write(file, GITHUB)
    await onJira('yes')
    expect([read(API), read(WEB)]).toEqual([JIRA, GITHUB])
    expect(said()).toContain('apps/acme-web did not get the job: its .saasfoundry.json does not follow the root.')
    expect(process.exitCode).toBe(1)
    // A job deleted meanwhile is not put back by that answer
    rmSync(join(dir, API))
    appOn('web', 'jira')
    await onJira('yes')
    expect([read(API), read(WEB)]).toEqual([undefined, JIRA])
  })

  it.each<[string, 0 | 1, string, () => void]>([
    ['there with no job and not ready', 1, 'its .saasfoundry.json does not follow the root', () => appOn('web', 'github-projects')],
    ['absent', 0, 'it is not here', () => rmSync(join(dir, 'apps/acme-web'), { recursive: true })],
    [
      'a link to another checkout',
      0,
      'it is reached through a link',
      () => (rmSync(join(dir, 'apps/acme-web'), { recursive: true }), symlinkSync(join(dir, 'apps/acme-api'), join(dir, 'apps/acme-web')))
    ]
  ])('with --pr-listener, for an app that is %s: exit %i', async (_name, code, why, change) => {
    project('jira', 'multirepo')
    change()
    await onJira('option')
    expect([read(LISTENER), read(API)]).toEqual([JIRA, JIRA])
    expect(said()).toContain(`apps/acme-web did not get the job: ${why}.`)
    expect(said()).not.toContain('left as it is')
    expect(process.exitCode ?? 0).toBe(code)
  })

  it('removes the untouched ones on No, and leaves the edited one', async () => {
    project('jira', 'multirepo')
    write(API, GITHUB)
    write(WEB, EDITED_GITHUB)
    await onJira('no')
    expect([read(API), read(WEB)]).toEqual([undefined, EDITED_GITHUB])
    expect(said()).toContain(`${WEB} ${WARNING}`)
  })

  it('gives an app of a monorepo no job: GitHub reads it at the top of a repository', async () => {
    project('jira', 'monorepo')
    mkdirSync(join(dir, 'apps/api/.claude/skills/sf-workflow'), { recursive: true })
    await onJira('yes')
    expect([read(LISTENER), read(`apps/api/${LISTENER}`)]).toEqual([JIRA, undefined])
  })
})

describe('a project that leaves Jira', () => {
  async function leave(tool: string, structure: 'cli' | 'multirepo' = 'cli', from = 'jira', rest = {}): Promise<void> {
    project(from, structure, rest)
    const former = await formerTools(dir, manifest())
    project(tool, structure, rest)
    await settleOtherListener(dir, manifest(), former, true)
  }

  it.each<[string, string | undefined, string, string | undefined]>([
    ['no job: it gets the one of GitHub Projects, as a new project does', undefined, GITHUB, undefined],
    ['the Jira one: it is replaced', JIRA, GITHUB, undefined],
    ['an edited Jira one: it is kept, with the other beside it', EDITED_JIRA, EDITED_JIRA, GITHUB],
    ['an edited GitHub one, kept all along: nothing', EDITED_GITHUB, EDITED_GITHUB, undefined]
  ])('for GitHub Projects, with %s', async (_name, before, after, sidecar) => {
    if (before !== undefined) write(LISTENER, before)
    await leave('github-projects')
    expect([read(LISTENER), read(SIDECAR)]).toEqual([after, sidecar])
  })

  it('records the baseline of the GitHub job in a generated project', async () => {
    const modules = { email: { provider: 'none' }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] }
    write(LISTENER, JIRA)
    await leave('github-projects', 'multirepo', 'jira', { modules, fileHashes: { 'AGENTS.md': 'x' } })
    expect(manifest().fileHashes).toMatchObject({ 'AGENTS.md': 'x', [LISTENER]: hashFileContent(GITHUB) })
  })

  it('never puts back the job a project on GitHub Projects deleted, in the root or in an app', async () => {
    await leave('github-projects', 'multirepo', 'github-projects')
    for (const folder of ['', 'apps/acme-api/', 'apps/acme-web/']) expect(read(`${folder}${LISTENER}`)).toBeUndefined()
    expect(out).toEqual([])
  })

  it('for no tool: names the Jira job that would fail, and leaves it', async () => {
    write(LISTENER, JIRA)
    await leave('none')
    expect(read(LISTENER)).toBe(JIRA)
    expect(said()).toContain('moves Jira tickets, which this project no longer has')
  })
})
