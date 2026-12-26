import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { copy } from 'fs-extra'
import inquirer from 'inquirer'
import shelljs from 'shelljs'

const mockHome = join(tmpdir(), `sf-update-jira-key-home-${process.pid}`)
jest.mock('inquirer')
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome }))
jest.mock('../../../utils', () => ({ ...jest.requireActual('../../../utils'), checkNodeVersion: jest.fn() }))
jest.mock('../../../prompts/update.prompts', () => ({ ...jest.requireActual('../../../prompts/update.prompts'), getModuleSelections: jest.fn().mockResolvedValue([]) }))
jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})
jest.mock('../../../workflow/apply-ticket-key', () => {
  const actual = jest.requireActual('../../../workflow/apply-ticket-key')
  return { ...actual, applyTicketKey: jest.fn(actual.applyTicketKey) }
})

import { version as cliVersion } from '../../../../package.json'
import { regenerateInTempDir, updateCommand } from '../../../commands/update'
import type { UpdateDryRunReport } from '../../../commands/update.options'
import { writeMultirepoAgentManifests } from '../../../installers/agent-topology'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { manifestSchemaUrl, type SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'
import { applyTicketKey } from '../../../workflow/apply-ticket-key'
import { renderCommitlintConfig, SHIPPED_COMMITLINT_CONFIG } from '../../../workflow/commitlint-config'

/**
 * `sf update` on a Jira project of an older CLI (#1577, AC-8, TC-BRD-013): migration 007 reads the key in the URL, and what depends on the key follows in the
 * same run. What the migration makes of each URL is in 007-jira-project-key.spec.ts.
 */
const mockedApply = applyTicketKey as jest.MockedFunction<typeof applyTicketKey>
const SITE_URL = 'https://your-domain.atlassian.net/browse/ABC'
const KEY = { style: 'key', projectKey: 'ABC' }
const SHIPPED = readFileSync(SHIPPED_COMMITLINT_CONFIG, 'utf8')
const KEYED = renderCommitlintConfig(SHIPPED, { style: 'key', projectKey: 'ABC' })
const EDITED = `${SHIPPED}// a rule of the team\n`
const LINT = 'commitlint.config.mjs'
const SIDECAR = `${LINT}.saasfoundry.new`
const COMMAND = 'sf workflow set-ticket-key'

type Structure = 'monorepo' | 'multirepo'
type Workflow = NonNullable<SaaSFoundryManifest['workflow']>

let root: string
let project: string
let cwd: string
let spies: jest.SpyInstance[]
let output: string[]

const at = (path: string): string => join(project, path)
const read = (path: string): string => readFileSync(at(path), 'utf8')
const manifestOf = (path = '.saasfoundry.json'): SaaSFoundryManifest => JSON.parse(read(path))
const write = (path: string, content: string): void => {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), content)
}
const printed = (): string => output.join('\n').replace(/\u001b\[[0-9;]*m/g, '')

function snapshot(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(project, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => [relative(project, file), readFileSync(file, 'latin1')])
  )
}

/** No file of the project and nothing printed holds the site. */
function noSite(): void {
  expect(printed()).not.toMatch(/your-domain|atlassian\.net/)
  expect(
    Object.entries(snapshot())
      .filter(([, content]) => content.includes('your-domain.atlassian.net/browse/ABC'))
      .map(([path]) => path)
  ).toEqual([])
}

const manifestFor = (workflow: Partial<Workflow> = {}, structure: Structure = 'monorepo'): SaaSFoundryManifest =>
  ({
    $schema: manifestSchemaUrl,
    manifestVersion: 6,
    version: cliVersion,
    generatedAt: '2026-12-01T00:00:00.000Z',
    structure,
    projectName: 'acme',
    mainBranch: 'main',
    modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] },
    workflow: {
      tool: 'jira',
      projectUrl: SITE_URL,
      workingBranch: 'develop',
      prTargetBranch: 'develop',
      branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
      commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] },
      ...workflow
    }
  }) as SaaSFoundryManifest

/** The files the key is in, without the rest of the templates. */
function light(workflow: Partial<Workflow> = {}, files: Record<string, string> = { [LINT]: SHIPPED }, structure: Structure = 'monorepo'): void {
  const manifest = manifestFor(workflow, structure)
  for (const [path, content] of Object.entries(files)) write(path, content)
  // The baseline is the shipped file, so an edited one is known as edited
  manifest.fileHashes = Object.fromEntries(Object.keys(files).map((path) => [path, hashFileContent(SHIPPED)]))
  write('.saasfoundry.json', JSON.stringify(manifest, null, 2))
}

/** A project as an older CLI generated it, number style, with the baselines it recorded. */
async function generate(structure: Structure): Promise<void> {
  const manifest = manifestFor({}, structure)
  manifest.modules!.harness = { version: 5, managed: true }
  const { tempDir, hashes } = await regenerateInTempDir({ ...manifest, workflow: { ...manifest.workflow!, projectUrl: undefined } }, root)
  await copy(join(tempDir, 'acme'), project)
  await rm(tempDir, { recursive: true, force: true })
  manifest.fileHashes = hashes
  write('.saasfoundry.json', `${JSON.stringify(manifest, null, 2)}\n`)
  await writeMultirepoAgentManifests(manifest, 'acme')
}

async function dryRun(): Promise<UpdateDryRunReport> {
  output = []
  await updateCommand({ dryRun: true, json: true })
  const text = output.join('')
  output = [text]
  return JSON.parse(text.slice(text.indexOf('{')))
}

async function update(): Promise<string> {
  output = []
  await updateCommand({})
  return printed()
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-update-jira-key-')))
  project = join(root, 'acme')
  mkdirSync(project)
  mkdirSync(mockHome, { recursive: true })
  cwd = process.cwd()
  process.chdir(project)
  process.exitCode = 0
  output = []
  mockedApply.mockClear()
  // Every question is answered by its default: no update, no module
  ;(inquirer.prompt as unknown as jest.Mock).mockImplementation((questions: Array<{ name: string; default?: unknown }>) =>
    Promise.resolve(Object.fromEntries([questions].flat().map(({ name, default: value }) => [name, value])))
  )
  const print = (...parts: unknown[]): void => void output.push(parts.join(' '))
  spies = [
    jest.spyOn(shelljs, 'exec').mockImplementation((() => ({ code: 0, stdout: '', stderr: '' })) as never),
    ...(['log', 'warn', 'error'] as const).map((method) => jest.spyOn(console, method).mockImplementation(print)),
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => output.push(String(chunk)) > 0) as never)
  ]
})

afterEach(async () => {
  for (const spy of spies) spy.mockRestore()
  process.chdir(cwd)
  process.exitCode = 0
  await rm(root, { recursive: true, force: true })
  await rm(mockHome, { recursive: true, force: true })
})

describe.each<[Structure, string[], string]>([
  ['monorepo', [LINT], 'AGENTS.md'],
  ['multirepo', ['apps/acme-api/commitlint.config.mjs', 'apps/acme-web/commitlint.config.js'], 'apps/acme-api/AGENTS.md']
])('a generated %s', (structure, commitlints, instructions) => {
  it('follows the key in the run that migrates it, a dry run writes nothing, and a second run has nothing to do', async () => {
    await generate(structure)
    const before = snapshot()

    const report = await dryRun()
    expect(snapshot()).toEqual(before)
    expect(report.ticketKey).toMatchObject({ projectKey: 'ABC', fromUrl: true, urlRemoved: true, sidecars: [], byHand: [] })
    expect(report.ticketKey?.written).toEqual(expect.arrayContaining([...commitlints, instructions, '.saasfoundry.json']))
    expect(JSON.stringify(report)).not.toMatch(/your-domain|atlassian\.net/)

    const text = await update()
    noSite()
    expect(text).toContain('jira-project-key')
    expect(process.exitCode).toBe(0)
    expect(manifestOf().manifestVersion).toBe(targetManifestVersion())
    for (const path of commitlints) {
      expect(read(path)).toBe(KEYED)
      expect(manifestOf().fileHashes?.[path]).toBe(hashFileContent(KEYED))
    }
    expect(read(instructions)).toContain('`<type>(<ticket>): <description>` with the ticket key')
    const manifests = structure === 'monorepo' ? ['.saasfoundry.json'] : ['.saasfoundry.json', 'apps/acme-api/.saasfoundry.json', 'apps/acme-web/.saasfoundry.json']
    for (const path of manifests) {
      expect(manifestOf(path).workflow).toMatchObject({ tool: 'jira', ticketKey: KEY, commitFormat: { pattern: 'type(N): description' } })
      expect(manifestOf(path).workflow).not.toHaveProperty('projectUrl')
    }
    expect(Object.keys(snapshot()).filter((path) => path.endsWith('.saasfoundry.new'))).toEqual([])

    const after = snapshot()
    expect((await dryRun()).ticketKey).toBeUndefined()
    await update()
    expect(snapshot()).toEqual(after)
  }, 300_000)
})

describe('the files that follow the key', () => {
  it('are said by a dry run in words too, which writes nothing', async () => {
    light()
    const before = snapshot()
    await updateCommand({ dryRun: true })
    expect(snapshot()).toEqual(before)
    expect(printed()).toContain('Would name the tickets by the key of the Jira project, read in workflow.projectUrl: ABC-12 instead of #12.')
    expect(printed()).toContain('Would remove workflow.projectUrl.')
    expect(printed()).toContain(`Would bring to the key ABC: ${LINT}`)
    noSiteIn(printed())
  })

  it('are finished by the next update when the first was cut short after the manifest', async () => {
    light()
    mockedApply.mockImplementationOnce(jest.requireActual('../../../workflow/apply-ticket-key').applyTicketKey)
    mockedApply.mockRejectedValueOnce(new Error('the disk is full'))
    const text = await update()
    expect(text).toContain('The files were not brought to the key ABC: the disk is full')
    expect(text).toContain(`The next sf update finishes it, or \`${COMMAND} ABC\`.`)
    expect(process.exitCode).toBe(1)
    expect(manifestOf()).toMatchObject({ manifestVersion: 7, workflow: { ticketKey: KEY } })
    expect(read(LINT)).toBe(SHIPPED)

    process.exitCode = 0
    expect((await dryRun()).ticketKey).toMatchObject({ projectKey: 'ABC', fromUrl: false, urlRemoved: false, written: expect.arrayContaining([LINT]) })
    expect(read(LINT)).toBe(SHIPPED)
    await update()
    expect(read(LINT)).toBe(KEYED)
    expect(manifestOf().fileHashes?.[LINT]).toBe(hashFileContent(KEYED))
    expect(process.exitCode).toBe(0)
    noSite()
  })

  it('keep what the team edited, with the new version beside it, proposed once', async () => {
    light({}, { [LINT]: EDITED })
    expect((await dryRun()).ticketKey?.sidecars).toEqual([LINT])
    expect(existsSync(at(SIDECAR))).toBe(false)

    await update()
    expect(read(LINT)).toBe(EDITED)
    expect(existsSync(at(SIDECAR))).toBe(true)
    noSite()

    // Still there while the team has not merged it, and not proposed again once it is gone
    await update()
    expect(existsSync(at(SIDECAR))).toBe(true)
    await rm(at(SIDECAR))
    await update()
    expect(existsSync(at(SIDECAR))).toBe(false)
  })
})

const noSiteIn = (text: string): void => expect(text).not.toMatch(/your-domain|atlassian\.net/)

describe('what is left to the developer', () => {
  it.each<[string, Partial<Workflow>, string, string]>([
    ['a URL that names no key', { projectUrl: 'https://your-domain.atlassian.net/browse/abc' }, 'no-key', 'workflow.projectUrl holds no key that can be read'],
    ['a ticketKey with another key', { ticketKey: { style: 'key', projectKey: 'XYZ' } }, 'contradiction', 'names another project than workflow.ticketKey'],
    ['a ticketKey in numbers', { ticketKey: { style: 'number' } }, 'contradiction', 'names another project than workflow.ticketKey']
  ])('%s: nothing is guessed, and the command is named', async (_name, workflow, reason, said) => {
    light(workflow)
    const before = manifestOf().workflow
    expect((await dryRun()).ticketKey).toMatchObject({ fromUrl: false, urlRemoved: false, urlKept: reason, written: [] })

    const text = await update()
    expect(text).toContain(said)
    expect(text).toContain(`\`${COMMAND} <KEY>\``)
    noSiteIn(text)
    expect(manifestOf()).toMatchObject({ manifestVersion: 7, workflow: before })
    expect(read(LINT)).toBe(SHIPPED)
    expect(process.exitCode).toBe(0)
  })

  const LINTS = { 'apps/acme-api/commitlint.config.mjs': SHIPPED, 'apps/acme-web/commitlint.config.js': SHIPPED }
  const API = 'apps/acme-api/.saasfoundry.json'
  const app = (workflow: Partial<Workflow>): string => JSON.stringify({ ...manifestFor(workflow), projection: { kind: 'api' } })

  it('an app that names another key than its root: no file follows', async () => {
    light({}, LINTS, 'multirepo')
    write(API, app({ projectUrl: undefined, ticketKey: { style: 'key', projectKey: 'XYZ' } }))
    write('apps/acme-web/.saasfoundry.json', app({}))
    const child = read(API)

    const text = await update()
    expect(text).toContain(`These apps name another tool or another key than the root, so no file was brought to the key ABC: ${API}`)
    expect(text).toContain(`\`${COMMAND} ABC\``)
    expect(read(API)).toBe(child)
    for (const path of Object.keys(LINTS)) expect(read(path)).toBe(SHIPPED)
  })

  it('and an app that holds the same URL loses it with its root', async () => {
    light({}, LINTS, 'multirepo')
    for (const name of ['api', 'web']) write(`apps/acme-${name}/.saasfoundry.json`, app({}))
    await update()
    noSite()
    for (const path of Object.keys(LINTS)) expect(read(path)).toBe(KEYED)
    expect(manifestOf(API).workflow).toMatchObject({ ticketKey: KEY })
  })
})

describe('after the review of the first version', () => {
  const LINTS = { 'apps/acme-api/commitlint.config.mjs': SHIPPED, 'apps/acme-web/commitlint.config.js': SHIPPED }
  const API = 'apps/acme-api/.saasfoundry.json'
  const WEB = 'apps/acme-web/.saasfoundry.json'
  const OLD_URL = 'HTTPS://someone:secret@your-domain.atlassian.net/browse/ABC'
  const APP_URL = 'https://jira.example.com/browse/ABC'
  const lineOf = (url: string): string => `- **Project URL**: ${url}\n`
  const KEY_LINE = '- **Project Key**: ABC\n'
  const section = (line: string, after = ''): string => `# acme\n\n## Workflow System\n\n- **Tool**: jira\n${line}- **Working Branch**: \`develop\`\n${after}\n## Next\n`
  const app = (workflow: Partial<Workflow>): string => JSON.stringify({ ...manifestFor(workflow), projection: { kind: 'multirepo-child', app: 'api', rootProjectName: 'acme' }, modules: {} })
  const LEFT = 'These lines still hold the address of a site, and are kept as they are: '

  const record = (path: string, content: string): void => {
    const manifest = manifestOf()
    write('.saasfoundry.json', JSON.stringify({ ...manifest, fileHashes: { ...manifest.fileHashes, [path]: hashFileContent(content) } }))
  }

  it('the Project URL line the CLI wrote becomes the key line, at the root and in the apps', async () => {
    light({ projectUrl: OLD_URL }, LINTS, 'multirepo')
    write(API, app({ projectUrl: APP_URL }))
    write(WEB, app({}))
    // The line of an app is the one of its root or its own
    const files = { 'AGENTS.md': OLD_URL, 'apps/acme-api/AGENTS.md': APP_URL, 'apps/acme-web/CLAUDE.md': OLD_URL }
    for (const [path, url] of Object.entries(files)) write(path, section(lineOf(url)))
    record('AGENTS.md', section(lineOf(OLD_URL)))

    const report = (await dryRun()).ticketKey
    expect(report?.written).toEqual(expect.arrayContaining(Object.keys(files)))
    expect(report).not.toHaveProperty('siteLines')
    for (const [path, url] of Object.entries(files)) expect(read(path)).toBe(section(lineOf(url)))

    const text = await update()
    for (const path of Object.keys(files)) expect(read(path)).toBe(section(KEY_LINE))
    expect(manifestOf().fileHashes?.['AGENTS.md']).toBe(hashFileContent(section(KEY_LINE)))
    expect(text).toContain('Removed workflow.projectUrl from .saasfoundry.json: the key names the project.')
    expect(text).not.toContain(LEFT)
    expect(text).not.toMatch(/outside the repository|jira\.example/)
    noSiteIn(text)
  })

  it('a Project URL line changed to another address is kept, and named by its place', async () => {
    light()
    const changed = 'https://wiki.example.com/acme'
    write('AGENTS.md', section(lineOf(changed)))
    expect((await dryRun()).ticketKey?.siteLines).toEqual([{ file: 'AGENTS.md', line: 7 }])
    const text = await update()
    expect(read('AGENTS.md')).toBe(section(`${KEY_LINE}${lineOf(changed)}`))
    expect(text).toContain(`${LEFT}AGENTS.md (line 7)`)
    expect(text).not.toContain('wiki.example')
  })

  it('names every line that holds the old host, in the instructions and README.md of the root and of each app', async () => {
    light({}, LINTS, 'multirepo')
    write(API, app({ projectUrl: APP_URL }))
    write(WEB, app({}))
    write('AGENTS.md', '# acme\n\nURL du projet: https://your-domain.atlassian.net/browse/ABC\n')
    write('README.md', '# acme\n\nhttps://other-your-domain.atlassian.net\nhttps://your-domain.atlassian.net.example.com\n[board](HTTPS://me@Your-Domain.Atlassian.NET:443/x)\n')
    write('apps/acme-api/README.md', 'see jira.example.com\n')
    write('apps/acme-web/CLAUDE.md', section('').replace('## Next\n', '## Next\n\n- **Project URL**: https://your-domain.atlassian.net\n'))
    const lines = [
      { file: 'AGENTS.md', line: 3 },
      { file: 'README.md', line: 5 },
      { file: 'apps/acme-api/README.md', line: 1 }
    ]
    const report = (await dryRun()).ticketKey
    expect(report?.siteLines).toEqual([...lines, { file: 'apps/acme-web/CLAUDE.md', line: 11 }])
    const kept = read('README.md')
    const text = await update()
    expect(text).toContain(`${LEFT}AGENTS.md (line 3), README.md (line 5), apps/acme-api/README.md (line 1), apps/acme-web/CLAUDE.md (line 11)`)
    expect(read('README.md')).toBe(kept)
    for (const said of [text, JSON.stringify(report)]) expect(said).not.toMatch(/your-domain|jira\.example/i)
  })

  it('a line the project wrote in the workflow section is kept and named by its place', async () => {
    light()
    const own = section('', '- **Project URL**: https://your-domain.atlassian.net/browse/ABC, ask us for access\n')
    const kept = own.replace('jira\n', `jira\n${KEY_LINE}`)
    write('AGENTS.md', own)
    write('apps/api/AGENTS.md', own)
    const lines = [
      { file: 'AGENTS.md', line: 8 },
      { file: 'apps/api/AGENTS.md', line: 8 }
    ]
    const report = (await dryRun()).ticketKey
    expect(report?.siteLines).toEqual(lines)
    noSiteIn(JSON.stringify(report))
    output = []
    await updateCommand({ dryRun: true })
    expect(printed()).toContain('AGENTS.md (line 8), apps/api/AGENTS.md (line 8)')
    noSiteIn(printed())

    for (let run = 0; run < 2; run++) {
      const text = await update()
      expect(text).toContain(`${LEFT}AGENTS.md (line 8), apps/api/AGENTS.md (line 8)`)
      noSiteIn(text)
      expect(read('AGENTS.md')).toBe(kept)
    }
  })

  it('names each app that still holds a URL', async () => {
    light({}, LINTS, 'multirepo')
    write(API, app({ projectUrl: 'https://your-domain.atlassian.net/jira/dashboards/1' }))
    write(WEB, app({}))
    expect((await dryRun()).ticketKey?.appsWithUrl).toEqual([API])
    for (let run = 0; run < 2; run++) {
      const text = await update()
      expect(text).toContain(`workflow.projectUrl still holds the address of a site in ${API}. Remove it there.`)
      noSiteIn(text)
    }
    expect(manifestOf(WEB).workflow).not.toHaveProperty('projectUrl')
  })

  it('never removes a proposal while the file does not read the key', async () => {
    light({ projectUrl: undefined, ticketKey: { style: 'key', projectKey: 'ABC' } }, { [LINT]: EDITED })
    record(LINT, KEYED)
    write(SIDECAR, KEYED)
    // Something else to write, so that the step runs
    write('AGENTS.md', section(''))
    const text = await update()
    expect(read('AGENTS.md')).toBe(section(KEY_LINE))
    expect(read(LINT)).toBe(EDITED)
    expect(read(SIDECAR)).toBe(KEYED)
    expect(text).toContain(`merge ${SIDECAR} into it`)
  })

  it('sends the update of an app beside its root to the root, and advises no command the app refuses', async () => {
    light({}, LINTS, 'multirepo')
    write(API, app({}))
    write(WEB, app({}))
    process.chdir(at('apps/acme-api'))
    expect((await dryRun()).ticketKey).toMatchObject({ runInRoot: true, written: [] })
    const text = await update()
    expect(text).toContain('Run `sf update` in the project root, two folders up.')
    expect(text).not.toContain(COMMAND)
    expect(read('apps/acme-api/commitlint.config.mjs')).toBe(SHIPPED)
    expect(process.exitCode).toBe(0)
  })

  it('follows the baseline of instructions that a run cut short left with the key line', async () => {
    light({ projectUrl: undefined, ticketKey: { style: 'key', projectKey: 'ABC' } })
    write('AGENTS.md', section(KEY_LINE))
    record('AGENTS.md', section(''))
    await update()
    expect(manifestOf().fileHashes?.['AGENTS.md']).toBe(hashFileContent(section(KEY_LINE)))
  })

  it('does not say that no key can be read in a URL that a migrated manifest holds', async () => {
    light()
    write('.saasfoundry.json', JSON.stringify({ ...manifestOf(), manifestVersion: 7 }))
    expect((await dryRun()).ticketKey?.urlKept).toBe('not-read')
    const text = await update()
    expect(text).toContain('workflow.projectUrl is no longer read for one in a manifest of this version')
    expect(text).not.toContain('holds no key')
    expect(text).toContain(`\`${COMMAND} <KEY>\``)
    noSiteIn(text)
  })
})

it('a GitHub Projects project gets the version, and nothing of this', async () => {
  light({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/1' })
  const { workflow } = manifestOf()
  expect((await dryRun()).ticketKey).toBeUndefined()
  await update()
  expect(manifestOf()).toMatchObject({ manifestVersion: 7, workflow })
  expect(read(LINT)).toBe(SHIPPED)
  expect(mockedApply).not.toHaveBeenCalled()
})
