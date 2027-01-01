import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { copy } from 'fs-extra'
import inquirer from 'inquirer'
import shelljs from 'shelljs'

const mockHome = join(tmpdir(), `sf-ticket-key-home-${process.pid}`)
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome }))
// What a preset switch starts gh with: a machine where gh is not installed
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execSync: jest.fn(() => {
    throw new Error('gh unavailable in tests')
  }),
  execFileSync: jest.fn(() => {
    throw Object.assign(new Error('gh unavailable in tests'), { code: 'ENOENT' })
  })
}))

import { computeFileUpdates, comparableTemplateHashes, regenerateInTempDir } from '../../../commands/update'
import { workflowAfterUse, workflowCommand } from '../../../commands/workflow'
import { summarizeManifest } from '../../../feedback/repro'
import { writeMultirepoAgentManifests } from '../../../installers/agent-topology'
import * as manifestFile from '../../../manifest-file'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { manifestSchemaUrl, type SaaSFoundryManifest } from '../../../types'
import { computeFileHashes, hashFileContent } from '../../../utils'
import { applyTicketKey } from '../../../workflow/apply-ticket-key'
import { renderCommitlintConfig, SHIPPED_COMMITLINT_CONFIG } from '../../../workflow/commitlint-config'

/**
 * `sf workflow set-ticket-key` (#1575, AC-7): the manifest, commitlint and the branch guard change together or not at all, on a project as `sf new`
 * generates it, in both structures, and `sf update` then has nothing to offer.
 */
const SHIPPED = readFileSync(SHIPPED_COMMITLINT_CONFIG, 'utf8')
const KEYED = renderCommitlintConfig(SHIPPED, { style: 'key', projectKey: 'PROJ' })
const GUARD = readFileSync(join(dirname(SHIPPED_COMMITLINT_CONFIG), '.husky/workflow-branch-guard.mjs'), 'utf8')
const GUARD_PATH = '.husky/workflow-branch-guard.mjs'

type Structure = 'monorepo' | 'multirepo'
const COMMITLINT: Record<Structure, string[]> = {
  monorepo: ['commitlint.config.mjs'],
  multirepo: ['apps/acme-api/commitlint.config.mjs', 'apps/acme-web/commitlint.config.js']
}

let root: string
let project: string
let cwd: string
let spies: jest.SpyInstance[]

const at = (path: string): string => join(project, path)
const read = (path: string): string => readFileSync(at(path), 'utf8')
const manifestOf = (path = '.saasfoundry.json'): SaaSFoundryManifest => JSON.parse(read(path))
const write = (path: string, content: string): void => {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), content)
}

/** Every file of the project and its bytes. */
function snapshot(folder = project): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => [relative(folder, file), readFileSync(file, 'latin1')])
  )
}

/** Files as `snapshot` read them. */
const restore = (files: Record<string, string>): void => Object.entries(files).forEach(([path, content]) => writeFileSync(at(path), content, 'latin1'))

const printed = (): string =>
  [console.log, console.error]
    .flatMap((fn) => (fn as jest.Mock).mock.calls)
    .map((call) => call.join(' '))
    .join('\n')
    .replace(/\u001b\[[0-9;]*m/g, '')

/** The command, and the code it exits with. */
async function run(...args: string[]): Promise<number> {
  process.exitCode = 0
  await workflowCommand('set-ticket-key', ...args)
  const code = Number(process.exitCode)
  process.exitCode = 0
  return code
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-set-ticket-key-')))
  project = join(root, 'acme')
  mkdirSync(project)
  mkdirSync(mockHome, { recursive: true })
  cwd = process.cwd()
  process.chdir(project)
  spies = [
    jest.spyOn(shelljs, 'exec').mockImplementation((() => ({ code: 0, stdout: '', stderr: '' })) as never),
    ...(['log', 'warn', 'error'] as const).map((method) => jest.spyOn(console, method).mockImplementation(() => {}))
  ]
})

afterEach(async () => {
  for (const spy of spies) spy.mockRestore()
  process.chdir(cwd)
  process.exitCode = 0
  await rm(root, { recursive: true, force: true })
  await rm(mockHome, { recursive: true, force: true })
})

const WORKFLOW: NonNullable<SaaSFoundryManifest['workflow']> = {
  tool: 'jira',
  workingBranch: 'develop',
  prTargetBranch: 'develop',
  branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
  commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] }
}

const manifestFor = (structure: Structure, workflow: Partial<typeof WORKFLOW> = {}): SaaSFoundryManifest =>
  ({
    $schema: manifestSchemaUrl,
    manifestVersion: targetManifestVersion(),
    version: '0.9.0',
    generatedAt: '2026-06-22T21:07:04.662Z',
    structure,
    projectName: 'acme',
    mainBranch: 'main',
    modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [], harness: { version: 5, managed: true } },
    workflow: { ...WORKFLOW, ...workflow }
  }) as SaaSFoundryManifest

/** A project as this CLI generates it, with the baselines `sf new` records. */
async function generate(structure: Structure, workflow: Partial<typeof WORKFLOW> = {}): Promise<SaaSFoundryManifest> {
  const manifest = manifestFor(structure, workflow)
  const { tempDir, hashes } = await regenerateInTempDir(manifest, root)
  await copy(join(tempDir, 'acme'), project)
  await rm(tempDir, { recursive: true, force: true })
  manifest.fileHashes = hashes
  write('.saasfoundry.json', `${JSON.stringify(manifest, null, 2)}\n`)
  await writeMultirepoAgentManifests(manifest, 'acme')
  return manifest
}

/** The template changes `sf update` would offer now. */
async function offered(): Promise<string[]> {
  const manifest = manifestOf()
  const { tempDir, hashes } = await regenerateInTempDir(manifest, project)
  await rm(tempDir, { recursive: true, force: true })
  const compared = comparableTemplateHashes(manifest.fileHashes!, await computeFileHashes('.'), hashes)
  return computeFileUpdates(compared.baseHashes, compared.currentHashes, compared.targetHashes).map((update) => `${update.action} ${update.path}`)
}

/** The files of a project this command reads, without the rest of the templates. */
function lightProject(workflow: Partial<typeof WORKFLOW> = {}, files: Record<string, string> = { 'commitlint.config.mjs': SHIPPED }, structure: Structure = 'monorepo'): void {
  const manifest = manifestFor(structure, workflow)
  for (const [path, content] of Object.entries(files)) write(path, content)
  manifest.fileHashes = Object.fromEntries(Object.entries(files).map(([path, content]) => [path, hashFileContent(content)]))
  write('.saasfoundry.json', JSON.stringify(manifest))
}

describe.each(['monorepo', 'multirepo'] as const)('a generated %s', (structure) => {
  it('changes with its baselines, leaves sf update nothing to offer, and comes back byte for byte', async () => {
    await generate(structure)
    const before = snapshot()
    expect(await offered()).toEqual([])

    expect(await run('PROJ')).toBe(0)
    for (const path of COMMITLINT[structure]) {
      expect(read(path)).toBe(KEYED)
      expect(manifestOf().fileHashes?.[path]).toBe(hashFileContent(KEYED))
    }
    expect(manifestOf().workflow).toMatchObject({ ticketKey: { style: 'key', projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description', types: ['feat', 'fix'] } })
    const instructions = structure === 'monorepo' ? 'AGENTS.md' : 'apps/acme-api/AGENTS.md'
    expect(read(instructions)).toContain('Pattern: `type(N): description`')
    expect(read(instructions)).toContain('`<type>(<ticket>): <description>` with the ticket key')
    expect(await offered()).toEqual([])
    // Nothing else moved
    const changed = Object.entries(snapshot()).filter(([path, content]) => before[path] !== content)
    expect(changed.map(([path]) => path.split('/').pop()!).every((name) => /^(?:commitlint\.config\.m?js|AGENTS\.md|README\.md|\.saasfoundry\.json)$/.test(name))).toBe(true)
    expect(printed()).toContain('no longer matched')

    expect(await run('--number')).toBe(0)
    expect(snapshot()).toEqual(before)
    expect(await offered()).toEqual([])
  }, 240_000)

  it('sees no change in number style: neither from the renderer nor from the command', async () => {
    await generate(structure)
    const before = snapshot()
    for (const path of COMMITLINT[structure]) expect(read(path)).toBe(SHIPPED)
    expect(await run('--number')).toBe(0)
    expect(snapshot()).toEqual(before)
    expect(printed()).toContain('Nothing to change')

    const { tempDir, hashes } = await regenerateInTempDir(manifestFor(structure, { ticketKey: { style: 'number' } }), root)
    await rm(tempDir, { recursive: true, force: true })
    expect(hashes).toEqual(manifestOf().fileHashes)
  }, 240_000)
})

describe('the manifests of a multirepo', () => {
  const API = 'apps/acme-api/.saasfoundry.json'

  it('all change: the hooks of an app read its own first', async () => {
    lightProject({}, Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])), 'multirepo')
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    const child = manifestOf(API)
    // An app whose tool is behind the root's, and a field of its own
    write(API, JSON.stringify({ ...child, workflow: { ...child.workflow, tool: 'github-projects', projectUrl: 'https://github.com/orgs/x/projects/1', localCi: { requiredStatuses: ['api'] } } }))

    expect(await run('PROJ')).toBe(0)
    expect(manifestOf(API).workflow).toMatchObject({ tool: 'jira', ticketKey: { projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description' }, localCi: { requiredStatuses: ['api'] } })
    expect(manifestOf('apps/acme-web/.saasfoundry.json').workflow?.ticketKey).toEqual({ style: 'key', projectKey: 'PROJ' })

    process.chdir(at('apps/acme-api'))
    const before = snapshot()
    expect(await run('OTHER')).toBe(2)
    expect(printed()).toContain('Run the command in the project root')
    expect(snapshot()).toEqual(before)
  })
})

describe('the project key in the workflow section of the instructions', () => {
  const section = (line: string, eol = '\n'): string =>
    `# acme\n\n- **Tool**: jira\n- **Project Key**: OF_ANOTHER_SECTION\n\n## Workflow System\n\n- **Tool**: jira\n${line}- **Working Branch**: \`develop\`\n\n## Next\n\n- **Tool**: jira\n`.replace(
      /\n/g,
      eol
    )

  it.each(['\n', '\r\n'])('comes, changes and goes with the key, with its baseline (line ending %j)', async (eol) => {
    const files = { 'commitlint.config.mjs': SHIPPED, 'AGENTS.md': section('', eol) }
    lightProject({}, files)
    for (const [arg, line] of [
      ['PROJ', '- **Project Key**: PROJ\n'],
      ['OTHER', '- **Project Key**: OTHER\n'],
      ['--number', '']
    ]) {
      expect(await run(arg)).toBe(0)
      expect(read('AGENTS.md')).toBe(section(line, eol))
      expect(manifestOf().fileHashes?.['AGENTS.md']).toBe(hashFileContent(section(line, eol)))
    }
  })

  it('keeps its baseline when the switch to another key was cut short, and stays absent for another tool', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'AGENTS.md': section('') })
    await run('PROJ')
    write('AGENTS.md', section('- **Project Key**: OTHER\n'))
    expect(await run('OTHER')).toBe(0)
    expect(manifestOf().fileHashes?.['AGENTS.md']).toBe(hashFileContent(section('- **Project Key**: OTHER\n')))

    const other = section('').replaceAll('jira', 'none')
    lightProject({ tool: 'none' }, { 'commitlint.config.mjs': SHIPPED, 'AGENTS.md': other })
    expect(await run('PROJ')).toBe(0)
    expect(read('AGENTS.md')).toBe(other)
  })

  it("is the project's own words where no switch wrote it", async () => {
    const mine = section('- **Project Key**: MINE\n')
    // Never switched: the line stays, whether the file is as it was recorded, edited, or not tracked
    for (const tracked of [mine, `${section('')}\nedited\n`, undefined]) {
      lightProject({}, { 'commitlint.config.mjs': SHIPPED, ...(tracked === undefined ? {} : { 'AGENTS.md': tracked }) })
      write('AGENTS.md', mine)
      const before = snapshot()
      expect(await run('--number')).toBe(0)
      expect(snapshot()).toEqual(before)
    }
    // A switch cut short: the file without the line is the one that was recorded, or another file still has keys
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'AGENTS.md': section('') })
    write('AGENTS.md', mine)
    expect(await run('--number')).toBe(0)
    expect(read('AGENTS.md')).toBe(section(''))
    lightProject({}, { 'commitlint.config.mjs': SHIPPED })
    write('commitlint.config.mjs', KEYED)
    write('AGENTS.md', mine)
    expect(await run('--number')).toBe(0)
    expect(read('AGENTS.md')).toBe(section(''))
  })

  it('is told from a line that says more than a key, which stays through a switch and back', async () => {
    const own = '- **Project Key**: MINE (ours)\n'
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'AGENTS.md': section(own) })
    expect(await run('PROJ')).toBe(0)
    expect(read('AGENTS.md')).toBe(section(`- **Project Key**: PROJ\n${own}`))
    expect(await run('--number')).toBe(0)
    expect(read('AGENTS.md')).toBe(section(own))
  })
})

describe('the project URL of the apps', () => {
  const SITE = 'https://your-domain.atlassian.net/browse/PROJ'
  const BOARD = 'https://github.com/orgs/x/projects/1'
  const API = 'apps/acme-api/.saasfoundry.json'
  const WEB = 'apps/acme-web/.saasfoundry.json'

  /** A root with a URL, and two apps still on GitHub Projects, one of them with its own. */
  const behind = async (tool: string, rootUrl = SITE): Promise<void> => {
    lightProject({ tool, projectUrl: rootUrl } as never, Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])), 'multirepo')
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    for (const [path, projectUrl] of [
      [API, undefined],
      [WEB, BOARD]
    ] as const) {
      const child = manifestOf(path)
      write(path, JSON.stringify({ ...child, workflow: { ...child.workflow, tool: 'github-projects', projectUrl } }))
    }
  }

  // With another tool too: an Atlassian site is no board of it (#1577)
  it.each(['jira', 'none'])('is never the Jira site of the root (%s), and an app that follows its tool loses the board of the old one', async (tool) => {
    await behind(tool)
    expect(await run('PROJ')).toBe(0)
    for (const path of [API, WEB]) {
      expect(manifestOf(path).workflow).toMatchObject({ tool, ticketKey: { projectKey: 'PROJ' } })
      expect(manifestOf(path).workflow).not.toHaveProperty('projectUrl')
    }
    expect(manifestOf().workflow?.projectUrl).toBe(SITE)
    expect(printed()).toContain(`${WEB} follows the root: its own workflow.projectUrl, "${BOARD}", is not kept.`)
    for (const path of [API, WEB]) expect(printed()).toContain(`${path} follows the root: its own workflow.tool, "github-projects", is not kept.`)
    expect(printed()).not.toContain(`${API} follows the root: its own workflow.projectUrl`)
  })

  /** The web app on a tool of its own, that can hold keys. */
  const onLinear = (projectUrl: string): void => {
    const child = manifestOf(WEB)
    write(WEB, JSON.stringify({ ...child, workflow: { ...child.workflow, tool: 'linear', projectUrl } }))
  }

  it('stays with its tool when that tool can hold keys and the root is not on Jira', async () => {
    await behind('none', 'https://example.test/board')
    onLinear('https://example.test/linear')
    expect(await run('PROJ')).toBe(0)
    expect(manifestOf(WEB).workflow).toMatchObject({ tool: 'linear', projectUrl: 'https://example.test/linear', ticketKey: { projectKey: 'PROJ' } })
    expect(printed()).not.toContain(`${WEB} follows the root`)
  })

  it('goes with its tool when the root is on Jira, and the output repeats no Jira site', async () => {
    await behind('jira')
    onLinear(`${SITE}-OF-THE-APP`)
    expect(await run('PROJ')).toBe(0)
    expect(manifestOf(WEB).workflow).toMatchObject({ tool: 'jira', ticketKey: { projectKey: 'PROJ' } })
    expect(manifestOf(WEB).workflow).not.toHaveProperty('projectUrl')
    expect(printed()).toContain(`${WEB} follows the root: its own workflow.tool, "linear", is not kept.`)
    expect(printed()).toContain(`${WEB} follows the root: its own workflow.projectUrl is not kept.`)
    expect(printed()).not.toContain('your-domain')
  })

  it('is a loss only for an app that had its own, when the caller changes the tool of the root', async () => {
    await behind('none', 'https://example.test/board')
    await run('PROJ')
    onLinear('https://example.test/linear')
    const change = await applyTicketKey(project, { style: 'number' }, { also: (manifest) => void Object.assign(manifest.workflow!, { tool: 'github-projects', projectUrl: BOARD }) })
    for (const path of [API, WEB]) expect(manifestOf(path).workflow).toMatchObject({ tool: 'github-projects', projectUrl: BOARD })
    expect(change.dropped).toEqual([
      { path: WEB, field: 'tool', value: 'linear' },
      { path: WEB, field: 'projectUrl', value: 'https://example.test/linear' }
    ])
  })

  it('is not copied when the caller changes it, and goes when the caller takes it out', async () => {
    await behind('jira')
    const key = { style: 'key', projectKey: 'PROJ' } as const
    await applyTicketKey(project, key, { also: (manifest) => void (manifest.workflow!.projectUrl = `${SITE}-2`) })
    for (const path of [API, WEB]) expect(manifestOf(path).workflow).not.toHaveProperty('projectUrl')
    // An app written before #1577 holds the site: it goes with the root's
    const child = manifestOf(WEB)
    write(WEB, JSON.stringify({ ...child, workflow: { ...child.workflow, projectUrl: SITE } }))
    await applyTicketKey(project, key, { also: (manifest) => void delete manifest.workflow!.projectUrl })
    expect(manifestOf(WEB).workflow).not.toHaveProperty('projectUrl')
  })

  it('follows the root with another tool', async () => {
    await behind('none', 'https://example.test/board')
    expect(await run('PROJ')).toBe(0)
    for (const path of [API, WEB]) expect(manifestOf(path).workflow).toMatchObject({ tool: 'none', projectUrl: 'https://example.test/board' })
  })
})

describe('files the project changed', () => {
  it('keeps an edited file with its baseline, and proposes the new one beside it', async () => {
    lightProject()
    const edited = `${SHIPPED}// ours\n`
    write('commitlint.config.mjs', edited)
    expect(await run('PROJ')).toBe(0)
    expect(read('commitlint.config.mjs')).toBe(edited)
    expect(read('commitlint.config.mjs.saasfoundry.new')).toBe(KEYED)
    expect(manifestOf().fileHashes?.['commitlint.config.mjs']).toBe(hashFileContent(SHIPPED))
    expect(manifestOf().workflow?.ticketKey).toEqual({ style: 'key', projectKey: 'PROJ' })
    expect(printed()).toContain('commitlint.config.mjs was edited')
  })

  it('takes a file already as asked for its own, so that a run cut short can be run again', async () => {
    lightProject()
    write('commitlint.config.mjs', KEYED)
    expect(await run('PROJ')).toBe(0)
    expect(existsSync(at('commitlint.config.mjs.saasfoundry.new'))).toBe(false)
    expect(manifestOf().fileHashes?.['commitlint.config.mjs']).toBe(hashFileContent(KEYED))
  })

  it('proposes the numbers again to a commitlint the project made read its keys in its own way', async () => {
    lightProject()
    await run('PROJ')
    const own = KEYED.split('PROJ-[1-9]').join('(?:PROJ|OPS)-[1-9]')
    write('commitlint.config.mjs', own)
    expect(await run('--number')).toBe(0)
    expect(read('commitlint.config.mjs')).toBe(own)
    expect(read('commitlint.config.mjs.saasfoundry.new')).toBe(SHIPPED)
  })

  it('never writes a file it does not track, and says what to change in it', async () => {
    lightProject({}, {})
    write('commitlint.config.mjs', SHIPPED)
    write('apps/api/.commitlintrc.json', '{}')
    expect(await run('PROJ')).toBe(0)
    expect(read('commitlint.config.mjs')).toBe(SHIPPED)
    expect(existsSync(at('commitlint.config.mjs.saasfoundry.new'))).toBe(false)
    expect(printed()).toContain('not written: apps/api/.commitlintrc.json, commitlint.config.mjs')
    expect(printed()).toContain('(PROJ-[1-9][0-9]*)')
  })

  it('writes neither through a link nor outside the project, and does not bring a deleted file back', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'apps/api/commitlint.config.mjs': SHIPPED })
    const outside = join(root, 'commitlint.config.mjs')
    writeFileSync(outside, SHIPPED)
    rmSync(at('commitlint.config.mjs'))
    symlinkSync(outside, at('commitlint.config.mjs'))
    rmSync(at('apps/api/commitlint.config.mjs'))
    const manifest = manifestOf()
    write('.saasfoundry.json', JSON.stringify({ ...manifest, fileHashes: { ...manifest.fileHashes, '../commitlint.config.mjs': hashFileContent(SHIPPED) } }))
    expect(await run('PROJ')).toBe(0)
    expect(readFileSync(outside, 'utf8')).toBe(SHIPPED)
    expect(existsSync(at('apps/api/commitlint.config.mjs'))).toBe(false)
  })

  it('brings a branch guard that reads numbers only up to date, with keys', async () => {
    const old = '// an earlier guard\n'
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, [GUARD_PATH]: old })
    expect(await run('--number')).toBe(0)
    expect(read(GUARD_PATH)).toBe(old)
    expect(await run('PROJ')).toBe(0)
    expect(read(GUARD_PATH)).toBe(GUARD)
    expect(manifestOf().fileHashes?.[GUARD_PATH]).toBe(hashFileContent(GUARD))
  })

  it('warns that the workflow scripts of an older harness read numbers only', async () => {
    lightProject()
    write('.claude/skills/sf-workflow/workflow-cli.sh', '#!/bin/bash\n')
    await run('PROJ')
    expect(printed()).toContain('run `sf update`')
  })
})

describe('everything or nothing', () => {
  const asRoot = process.getuid?.() === 0

  it('puts every file back when the manifest cannot be written last', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'apps/api/commitlint.config.mjs': SHIPPED, [GUARD_PATH]: '// old\n', 'README.md': 'Commits follow `<type>(#<ticket>): <description>`.\n' })
    // One edited file, whose sidecar must go, and one whose earlier sidecar must stay as it was
    write('apps/api/commitlint.config.mjs', `${SHIPPED}// ours\n`)
    write('apps/web/commitlint.config.js', `${SHIPPED}// ours\n`)
    write('apps/web/commitlint.config.js.saasfoundry.new', KEYED.split('PROJ').join('OLD'))
    const manifest = manifestOf()
    write('.saasfoundry.json', JSON.stringify({ ...manifest, fileHashes: { ...manifest.fileHashes, 'apps/web/commitlint.config.js': hashFileContent(SHIPPED) } }))
    const before = snapshot()
    const theirs = `${read('.saasfoundry.json')}\n`

    // Someone else writes the manifest while the command runs: its own write is refused, after every other file was written
    const attempt = applyTicketKey(project, { style: 'key', projectKey: 'PROJ' }, { also: () => write('.saasfoundry.json', theirs) })
    await expect(attempt).rejects.toThrow('changed during the update')
    expect(snapshot()).toEqual({ ...before, '.saasfoundry.json': theirs })
  })
  ;(asRoot ? it.skip : it)('puts the first app back when the second cannot be written, exit 1', async () => {
    lightProject({}, Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])), 'multirepo')
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    const before = snapshot()
    chmodSync(at('apps/acme-web'), 0o555)
    try {
      expect(await run('PROJ')).toBe(1)
    } finally {
      chmodSync(at('apps/acme-web'), 0o755)
    }
    expect(printed()).toContain('The ticket key was not set')
    expect(snapshot()).toEqual(before)
  })

  it('keeps a switch that landed when only the check after it failed', async () => {
    lightProject()
    const mutate = manifestFile.mutateProjectManifestSafe
    spies.push(
      jest.spyOn(manifestFile, 'mutateProjectManifestSafe').mockImplementation(async (...args) => {
        await mutate(...args)
        throw new Error('the directory changed')
      })
    )
    expect(await run('PROJ')).toBe(1)
    expect(printed()).toContain('every file was written, but the manifest could not be checked')
    expect(read('commitlint.config.mjs')).toBe(KEYED)
    expect(manifestOf().workflow?.ticketKey).toEqual({ style: 'key', projectKey: 'PROJ' })
  })
  ;(asRoot ? it.skip : it)('names a file it could not put back', async () => {
    lightProject({}, { 'apps/api/commitlint.config.mjs': SHIPPED })
    const mutate = manifestFile.mutateProjectManifestSafe
    spies.push(
      jest.spyOn(manifestFile, 'mutateProjectManifestSafe').mockImplementation((folder, change) =>
        mutate(folder, async (manifest) => {
          await change(manifest)
          chmodSync(at('apps/api'), 0o555)
          throw new Error('the disk is full')
        })
      )
    )
    try {
      expect(await run('PROJ')).toBe(1)
    } finally {
      chmodSync(at('apps/api'), 0o755)
    }
    expect(printed()).toContain(`restore them with git: ${at('apps/api/commitlint.config.mjs')}`)
  })

  it('leaves no temporary file, and replaces a file whole', async () => {
    lightProject()
    const inode = statSync(at('commitlint.config.mjs')).ino
    const names = Object.keys(snapshot())
    await run('PROJ')
    expect(statSync(at('commitlint.config.mjs')).ino).not.toBe(inode)
    expect(Object.keys(snapshot())).toEqual(names)
  })

  it('leaves no temporary file when a file cannot be replaced', async () => {
    lightProject()
    const before = snapshot()
    const fs = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const rename = fs.rename
    let temporary = ''
    const refused = jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!String(to).endsWith('commitlint.config.mjs')) return rename(from, to)
      temporary = String(from)
      throw new Error('the disk is full')
    })
    spies.push(refused)
    expect(await run('PROJ')).toBe(1)
    expect(temporary).not.toBe('')
    expect(snapshot()).toEqual(before)

    // Killed there, the run would have left it: the next one knows it by its name
    refused.mockRestore()
    writeFileSync(temporary, 'half a fi')
    expect(await run('--number')).toBe(0)
    expect(existsSync(temporary)).toBe(false)
  })

  it.each(['PROJ', '--number'])('removes the temporary files of a killed run, and nothing else, with %s', async (asked) => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, [GUARD_PATH]: GUARD })
    const id = '.sf-ticket-key-0f8fad5b-d9cb-469f-a165-70867728950e.tmp'
    const ours = [`commitlint.config.mjs${id}`, `commitlint.config.mjs.saasfoundry.new${id}`, `${GUARD_PATH}${id}`, `AGENTS.md${id}`]
    const theirs = [`other.mjs${id}`, `src/commitlint.config.mjs${id}`, 'commitlint.config.mjs.0f8fad5b-d9cb-469f-a165-70867728950e.tmp', 'README.md.sf-ticket-key-1.tmp', `${id}`]
    for (const path of [...ours, ...theirs]) write(path, 'half a fi')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'theirs')
    symlinkSync(outside, at(`README.md${id}`))
    expect(await run(asked)).toBe(0)
    expect(ours.filter((path) => existsSync(at(path)))).toEqual([])
    expect(theirs.filter((path) => !existsSync(at(path)))).toEqual([])
    expect(lstatSync(at(`README.md${id}`)).isSymbolicLink()).toBe(true)
  })

  it('writes what the caller adds in the same write, before the tool is checked', async () => {
    lightProject({ tool: 'github-projects' })
    const change = await applyTicketKey(
      project,
      { style: 'key', projectKey: 'PROJ' },
      {
        also: (manifest) => {
          manifest.workflow!.tool = 'jira'
        }
      }
    )
    expect(change).toMatchObject({ switched: true, written: ['commitlint.config.mjs', '.saasfoundry.json'] })
    expect(manifestOf().workflow).toMatchObject({ tool: 'jira', ticketKey: { projectKey: 'PROJ' } })
    expect(change.manifest).toEqual(manifestOf())
  })

  it('keeps the mode of a file', async () => {
    lightProject()
    chmodSync(at('commitlint.config.mjs'), 0o600)
    await run('PROJ')
    expect(statSync(at('commitlint.config.mjs')).mode & 0o777).toBe(0o600)
  })
})

describe('a manifest and files that disagree', () => {
  const README = 'Commits follow `<type>(#<ticket>): <description>`.\n'
  const FILES = { 'commitlint.config.mjs': SHIPPED, 'README.md': README, [GUARD_PATH]: GUARD }

  it('finishes a field set by hand', async () => {
    lightProject({ ticketKey: { style: 'key', projectKey: 'PROJ' } }, FILES)
    expect(await run('PROJ')).toBe(0)
    expect(printed()).not.toContain('Nothing to change')
    expect(read('commitlint.config.mjs')).toBe(KEYED)
    expect(manifestOf().fileHashes?.['commitlint.config.mjs']).toBe(hashFileContent(KEYED))
    expect(read('README.md')).toContain('`<type>(<ticket>): <description>`')
    expect(manifestOf().workflow?.commitFormat?.pattern).toBe('type(N): description')
  })

  /** Every state a killed switch can leave: the first files are in the new style, the rest and the manifest are not. */
  const cut = async (from: string, to: string, structure: Structure, settle: string): Promise<void> => {
    const sentences = { 'AGENTS.md': '## Workflow System\n\nPattern: `type(#N): description`\n', 'README.md': README }
    const files = structure === 'monorepo' ? { ...FILES, ...sentences } : { ...sentences, ...Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])) }
    lightProject({}, files, structure)
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    // Both ends in the layout this command writes
    await run('PROJ')
    await run('--number')
    const states: Record<string, Record<string, string>> = { '--number': snapshot() }
    await run('PROJ')
    states.PROJ = snapshot()
    const moved = Object.keys(states[to]).filter((path) => states[from][path] !== states[to][path] && path !== '.saasfoundry.json')
    expect(moved.length).toBeGreaterThan(2)
    for (let mask = 1; mask < 2 ** moved.length; mask++) {
      restore(states[from])
      moved.forEach((path, index) => mask & (1 << index) && restore({ [path]: states[to][path] }))
      expect(await run(settle)).toBe(0)
      expect(snapshot()).toEqual(states[settle])
    }
  }

  it.each([
    ['--number', 'PROJ', 'monorepo', 'PROJ'],
    ['PROJ', '--number', 'monorepo', 'PROJ'],
    ['PROJ', '--number', 'monorepo', '--number'],
    ['--number', 'PROJ', 'multirepo', 'PROJ'],
    ['PROJ', '--number', 'multirepo', 'PROJ'],
    ['PROJ', '--number', 'multirepo', '--number']
  ] as const)('a switch from %s to %s cut short anywhere in a %s is finished by %s', cut, 120_000)

  it.each(['monorepo', 'multirepo'] as const)('a switch to keys cut short in a %s is taken back by --number, in the order it writes', async (structure) => {
    const files = structure === 'monorepo' ? FILES : { 'README.md': README, ...Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])) }
    lightProject({}, files, structure)
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    await run('PROJ')
    await run('--number')
    const numbers = snapshot()
    const { written } = await applyTicketKey(project, { style: 'key', projectKey: 'PROJ' })
    const keys = snapshot()
    for (let done = 1; done < written.length; done++) {
      restore(numbers)
      for (const path of written.slice(0, done)) restore({ [path]: keys[path] })
      // The function #1577 calls behaves as the command does
      const change = await applyTicketKey(project, { style: 'number' })
      expect(change.switched).toBe(false)
      expect(snapshot()).toEqual(numbers)
    }
  })

  it('takes the sentence of an edited file back too, when commitlint shows a switch was cut short', async () => {
    lightProject({}, FILES)
    write('README.md', README + 'Ours.\n')
    const before = snapshot()
    write('commitlint.config.mjs', KEYED)
    write('README.md', 'Commits follow `<type>(<ticket>): <description>`.\nOurs.\n')
    // commitlint last: were this run cut short too, it would still show it
    expect((await applyTicketKey(project, { style: 'number' })).written).toEqual(['README.md', 'commitlint.config.mjs'])
    expect(snapshot()).toEqual(before)
  })

  it('leaves a project that never switched as it is, whatever its files say', async () => {
    const older = SHIPPED.replace('must be the number', 'has to be the number')
    lightProject({ ticketKey: null as never, commitFormat: { pattern: 'type(ticket): description' } }, { 'commitlint.config.mjs': older, 'README.md': 'Ours: `<type>(<ticket>): <description>`.\n' })
    write('apps/api/.commitlintrc.json', '{}')
    write('AGENTS.md', 'Pattern: `type(N): description`\n')
    const before = snapshot()
    expect(await run('--number')).toBe(0)
    expect(printed()).toContain('Nothing to change')
    expect(printed()).not.toContain('⚠️')
    expect(snapshot()).toEqual(before)
  })

  it('leaves a number project whose commitlint also takes a key of its own', async () => {
    const both = SHIPPED.replace('/^#\\d+$/.test(scope)', '/^#\\d+$/.test(scope) || /^ABC-[1-9][0-9]*$/.test(scope)')
    expect(both).not.toBe(SHIPPED)
    // The baseline of an earlier release, so that a proposal would not equal it
    lightProject({}, { 'commitlint.config.mjs': '// earlier\n' })
    write('commitlint.config.mjs', both)
    write('apps/api/commitlint.config.mjs', both)
    write('AGENTS.md', 'Ours: `<type>(<ticket>): <description>`.\n')
    const before = snapshot()
    expect(await run('--number')).toBe(0)
    expect(printed()).toContain('Nothing to change')
    expect(printed()).not.toContain('⚠️')
    expect(snapshot()).toEqual(before)
  })

  it('refuses to write over a proposal someone changed, and never removes one', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'README.md': README })
    const proposal = 'commitlint.config.mjs.saasfoundry.new'
    write('commitlint.config.mjs', `${SHIPPED}// ours\n`)
    write(proposal, `${SHIPPED}// half merged\n`)
    const before = snapshot()
    expect(await run('PROJ')).toBe(2)
    expect(printed()).toContain(`${proposal} holds a text this command did not write`)
    expect(snapshot()).toEqual(before)

    write('commitlint.config.mjs', KEYED)
    expect(await run('PROJ')).toBe(0)
    expect(read(proposal)).toBe(`${SHIPPED}// half merged\n`)
  })

  it('goes back without a proposal equal to what was edited from, and takes its own away', async () => {
    lightProject()
    write('commitlint.config.mjs', `${SHIPPED}// ours\n`)
    const before = snapshot()
    await run('PROJ')
    expect(read('commitlint.config.mjs.saasfoundry.new')).toBe(KEYED)
    expect(await run('--number')).toBe(0)
    expect(Object.keys(snapshot())).toEqual(Object.keys(before))
    // Merged by hand, the file has to come back by hand too
    await run('PROJ')
    write('commitlint.config.mjs', `${KEYED}// ours\n`)
    rmSync(at('commitlint.config.mjs.saasfoundry.new'))
    expect(await run('PROJ')).toBe(0)
    expect(existsSync(at('commitlint.config.mjs.saasfoundry.new'))).toBe(false)
    expect(await run('--number')).toBe(0)
    expect(existsSync(at('commitlint.config.mjs.saasfoundry.new'))).toBe(false)
    expect(printed()).toContain('so not written: commitlint.config.mjs')
  })

  it('takes a proposal of its own away from a file merged by hand too, and leaves one someone changed', async () => {
    const proposal = 'commitlint.config.mjs.saasfoundry.new'
    for (const [content, kept] of [
      [KEYED, false],
      [`${KEYED}// half merged\n`, true]
    ] as const) {
      lightProject({ ticketKey: { style: 'key', projectKey: 'PROJ' } })
      write('commitlint.config.mjs', `${KEYED}// ours\n`)
      write(proposal, content)
      expect(await run('--number')).toBe(0)
      expect(existsSync(at(proposal))).toBe(kept)
    }
  })
})

describe('links', () => {
  it('names a linked file, app folder and app manifest, and writes through none', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'apps/acme-api/commitlint.config.mjs': SHIPPED, [GUARD_PATH]: '// old\n' }, 'multirepo')
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const child = JSON.stringify(manifestOf())
    for (const [name, content] of Object.entries({ 'commitlint.config.mjs': SHIPPED, 'guard.mjs': '// old\n', '.saasfoundry.json': child, 'AGENTS.md': 'Use `<type>(#<ticket>): <description>`.\n' })) {
      writeFileSync(join(outside, name), content)
    }
    rmSync(at('apps/acme-api'), { recursive: true })
    symlinkSync(outside, at('apps/acme-api'))
    rmSync(at('commitlint.config.mjs'))
    symlinkSync(join(outside, 'commitlint.config.mjs'), at('commitlint.config.mjs'))
    rmSync(at(GUARD_PATH))
    symlinkSync(join(outside, 'guard.mjs'), at(GUARD_PATH))
    mkdirSync(at('apps/acme-web'))
    symlinkSync(join(outside, '.saasfoundry.json'), at('apps/acme-web/.saasfoundry.json'))
    const before = snapshot(outside)

    const change = await applyTicketKey(project, { style: 'key', projectKey: 'PROJ' })
    expect(snapshot(outside)).toEqual(before)
    expect(change.written).toEqual(['.saasfoundry.json'])
    expect(change.byHand).toEqual([
      GUARD_PATH,
      'apps/acme-api/.saasfoundry.json',
      'apps/acme-api/AGENTS.md',
      'apps/acme-api/commitlint.config.mjs',
      'apps/acme-web/.saasfoundry.json',
      'commitlint.config.mjs'
    ])
    expect(await run('PROJ')).toBe(0)
    expect(printed()).toContain('not every file follows')
  })

  it('refuses a proposal that would go through a link, before the first write', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED, 'apps/api/commitlint.config.mjs': SHIPPED })
    write('commitlint.config.mjs', `${SHIPPED}// ours\n`)
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'theirs')
    symlinkSync(outside, at('commitlint.config.mjs.saasfoundry.new'))
    const before = snapshot()
    expect(await run('PROJ')).toBe(2)
    expect(printed()).toContain('commitlint.config.mjs.saasfoundry.new is not a regular file')
    expect(readFileSync(outside, 'utf8')).toBe('theirs')
    expect(snapshot()).toEqual(before)
  })

  it('takes a CLAUDE.md that is a link to AGENTS.md for the same file', async () => {
    lightProject({}, { 'AGENTS.md': 'Use `<type>(#<ticket>): <description>`.\n' })
    symlinkSync('AGENTS.md', at('CLAUDE.md'))
    const change = await applyTicketKey(project, { style: 'key', projectKey: 'PROJ' })
    expect(change).toMatchObject({ written: ['AGENTS.md', '.saasfoundry.json'], byHand: [] })
  })
})

describe('the instructions of the project', () => {
  const FORMAT = 'Use `<type>(#<ticket>): <description>`.\n'

  it('keeps the baseline of an edited AGENTS.md, so that sf update still sees the edit', async () => {
    lightProject({}, { 'AGENTS.md': FORMAT, 'README.md': FORMAT })
    write('AGENTS.md', `${FORMAT}Our own rule.\n`)
    await run('PROJ')
    expect(read('AGENTS.md')).toBe('Use `<type>(<ticket>): <description>`.\nOur own rule.\n')
    expect(manifestOf().fileHashes?.['AGENTS.md']).toBe(hashFileContent(FORMAT))
    expect(manifestOf().fileHashes?.['README.md']).toBe(hashFileContent(read('README.md')))
  })

  it('changes CLAUDE.md too, and the pattern in the workflow section only', async () => {
    lightProject({}, {})
    const line = 'Pattern: `type(#N): description`\n'
    write('CLAUDE.md', `${line}\n## Workflow System\n\n${line}\n## Ours\n\n${line}`)
    expect(await run('PROJ')).toBe(0)
    expect(read('CLAUDE.md')).toBe(`${line}\n## Workflow System\n\nPattern: \`type(N): description\`\n\n## Ours\n\n${line}`)
  })
})

describe('refusals write nothing and exit 2', () => {
  it.each([
    ['a workflow that is a text', { workflow: 'jira' }, 'workflow is not an object'],
    ['a pattern that is a number', { workflow: { ...WORKFLOW, commitFormat: { pattern: 12 } } }, 'commitFormat.pattern is not a text'],
    ['a pattern that is null', { workflow: { ...WORKFLOW, commitFormat: { pattern: null } } }, 'commitFormat.pattern is not a text']
  ])('%s', async (_name, fields, message) => {
    lightProject()
    write('.saasfoundry.json', JSON.stringify({ ...manifestOf(), ...fields }))
    const before = snapshot()
    expect(await run('PROJ')).toBe(2)
    expect(printed()).toContain(message)
    expect(snapshot()).toEqual(before)
  })

  it('an app manifest that is not valid JSON', async () => {
    lightProject({}, { 'commitlint.config.mjs': SHIPPED }, 'multirepo')
    write('apps/acme-api/.saasfoundry.json', '{ "workflow": ')
    const before = snapshot()
    expect(await run('PROJ')).toBe(2)
    expect(printed()).toContain('apps/acme-api/.saasfoundry.json is not valid JSON')
    expect(snapshot()).toEqual(before)
  })

  it.each([[[]], [['proj']], [['P']], [['PROJ-1']], [['PROJ\n']], [['A") | halt #']], [['$(id)']], [['PROJ', 'OTHER']], [['PROJ', '--number']], [['--numbers']], [['']]])('%j', async (args) => {
    lightProject()
    const before = snapshot()
    expect(await run(...args)).toBe(2)
    expect(snapshot()).toEqual(before)
    expect(printed()).toContain('Nothing was written')
  })

  it('keys on GitHub Projects, whose tickets are issues', async () => {
    lightProject({ tool: 'github-projects' })
    const before = snapshot()
    expect(await run('PROJ')).toBe(2)
    expect(printed()).toContain('whose tickets are GitHub issue numbers')
    expect(snapshot()).toEqual(before)
  })

  it('a project with no workflow', async () => {
    write('.saasfoundry.json', JSON.stringify({ projectName: 'acme' }))
    expect(await run('PROJ')).toBe(2)
    expect(read('.saasfoundry.json')).toBe('{"projectName":"acme"}')
  })
})

describe('other cases of the manifest', () => {
  it('repairs a field that does not hold, and goes from one key to another', async () => {
    lightProject({ ticketKey: { style: 'key' } })
    expect(await run('PROJ')).toBe(0)
    expect(read('commitlint.config.mjs')).toBe(KEYED)
    expect(await run('OTHER')).toBe(0)
    expect(read('commitlint.config.mjs')).toBe(renderCommitlintConfig(SHIPPED, { style: 'key', projectKey: 'OTHER' }))
    const before = snapshot()
    expect(await run('OTHER')).toBe(0)
    expect(snapshot()).toEqual(before)
  })

  it('does not rewrite the layout of a manifest that already is as asked', async () => {
    lightProject()
    const before = snapshot()
    expect(await run('--number')).toBe(0)
    expect(printed()).toContain('Nothing to change')
    expect(snapshot()).toEqual(before)
  })

  it('says which pattern it leaves', async () => {
    lightProject({ commitFormat: { pattern: '#N type: description' } })
    expect(await run('PROJ')).toBe(0)
    expect(manifestOf().workflow?.commitFormat?.pattern).toBe('#N type: description')
    expect(printed()).toContain('left as it is, "#N type: description"')
  })

  it('never reaches a feedback report', async () => {
    lightProject()
    await run('SECRETKEY')
    expect(JSON.stringify(summarizeManifest(manifestOf()))).not.toContain('SECRETKEY')
  })
})

describe('sf workflow use', () => {
  const template = { name: 'Board', tool: 'github-projects', statuses: [{ name: 'Backlog' }], commitFormat: { pattern: 'type(#N): description' } } as never

  it('drops the key on GitHub Projects, keeps it elsewhere, and leaves a number project alone', () => {
    const keyed = { ...WORKFLOW, tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description' } } as typeof WORKFLOW
    expect(workflowAfterUse(keyed, template, 'board', undefined)).not.toHaveProperty('ticketKey')
    const kept = workflowAfterUse(keyed, { ...(template as object), tool: 'none' } as never, 'board', undefined)
    expect(kept).toMatchObject({ ticketKey: { projectKey: 'PROJ' }, commitFormat: { pattern: 'type(N): description' } })
    const explicit = workflowAfterUse({ ...WORKFLOW, ticketKey: { style: 'number' } }, template, 'board', undefined)
    expect(explicit).toMatchObject({ ticketKey: { style: 'number' }, commitFormat: { pattern: 'type(#N): description' } })
  })

  it('never reads a damaged key as numbers: GitHub Projects drops it', () => {
    const damaged = { ...WORKFLOW, ticketKey: { style: 'key' } } as typeof WORKFLOW
    expect(workflowAfterUse(damaged, template, 'board', undefined)).not.toHaveProperty('ticketKey')
  })

  it('is refused inside an app with exit code 2, and shows the key in the root', async () => {
    lightProject({}, Object.fromEntries(COMMITLINT.multirepo.map((path) => [path, SHIPPED])), 'multirepo')
    await writeMultirepoAgentManifests({ ...manifestOf(), modules: { harness: { version: 5 } } } as SaaSFoundryManifest, 'acme')
    await run('PROJ')
    await workflowCommand('show')
    expect(printed()).toContain('Project key: PROJ')
    expect(printed()).not.toContain('Tickets:')

    // The prompt names the template: what it records is the numbered form, as with a name on the command line
    spies.push(jest.spyOn(inquirer, 'prompt').mockResolvedValue({ name: 'asked', description: '' } as never))
    await workflowCommand('save')
    const saved = join(mockHome, '.claude/workflows/asked.json')
    const recorded = JSON.parse(readFileSync(saved, 'utf8'))
    expect(recorded.commitFormat.pattern).toBe('type(#N): description')
    writeFileSync(saved, JSON.stringify({ ...recorded, tool: 'github-projects' }))

    const before = snapshot()
    process.chdir(at('apps/acme-api'))
    process.exitCode = 0
    await workflowCommand('use', 'asked', '--project-url', 'https://github.com/orgs/FakeOrg/projects/9')
    expect(process.exitCode).toBe(2)
    expect(printed()).toContain('Run the command in the project root')
    expect(snapshot()).toEqual(before)
  })

  it.each([
    ['jira', { style: 'key', projectKey: 'PROJ' }, ['Project key: PROJ']],
    ['jira', { style: 'key', projectKey: 'proj' }, ['Tickets: workflow.ticketKey.projectKey is not a project key']],
    ['none', { style: 'key', projectKey: 'PROJ' }, ['Tickets: a ticket key such as PROJ-12']],
    ['none', undefined, []]
  ])('shows the key once: %s %j', async (tool, ticketKey, lines) => {
    lightProject({ tool, ticketKey } as never)
    await workflowCommand('show')
    const shown = printed().split('\n')
    expect(shown.filter((line) => /^(?:Project key|Tickets):/.test(line))).toEqual(lines)
  })

  it('puts commitlint back in number style in the same write as the board', async () => {
    lightProject()
    await run('PROJ')
    // Saved from a project with keys, the template holds the numbered form: it serves both
    await workflowCommand('save', 'shared')
    const saved = join(mockHome, '.claude/workflows/shared.json')
    const recorded = JSON.parse(readFileSync(saved, 'utf8'))
    expect(recorded.commitFormat.pattern).toBe('type(#N): description')
    writeFileSync(saved, JSON.stringify({ ...recorded, tool: 'github-projects' }))

    await workflowCommand('use', 'shared', '--project-url', 'https://github.com/orgs/FakeOrg/projects/9')
    expect(manifestOf().workflow).toMatchObject({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/9', commitFormat: { pattern: 'type(#N): description' } })
    expect(manifestOf().workflow).not.toHaveProperty('ticketKey')
    expect(read('commitlint.config.mjs')).toBe(SHIPPED)
  })
})
