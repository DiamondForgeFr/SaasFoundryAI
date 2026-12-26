import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

const HOME_DIR = join(tmpdir(), `sf-jira-site-home-${process.pid}`)

jest.mock('inquirer')
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => HOME_DIR }))
// Jira cannot be selected before its adapter declares a contract: lifted here only, by the tests that apply a template to it
jest.mock('../../../utils/board-adapter-contract', () => {
  const actual = jest.requireActual('../../../utils/board-adapter-contract')
  return { ...actual, boardToolRefusal: jest.fn(actual.boardToolRefusal) }
})

import { buildPrefillFromOptions } from '../../../commands/new.options'
import { securityDeclareCommand, securityScanClearCommand, securityScanStatusCommand, securityStatusCommand } from '../../../commands/security'
import { securityTicketCommand } from '../../../commands/security-ticket'
import { securityUnblockListCommand, securityUnblockVerifyCommand } from '../../../commands/security-unblock'
import { statusCommand } from '../../../commands/status'
import { updateCommand } from '../../../commands/update'
import { workflowAfterUse, workflowCommand } from '../../../commands/workflow'
import { collectReproContext, formatBugBody } from '../../../feedback/bug'
import { readProjectRouting } from '../../../harness/project-routing'
import { projectMultirepoChildManifest } from '../../../installers/agent-topology'
import { mergeHarnessUserFiles } from '../../../installers/harness.installer'
import { injectWorkflowSection } from '../../../installers/workflow-skill.installer'
import { mutateProjectManifestSafe } from '../../../manifest-file'
import { parseArgs as applyArgs, runApplyUpdate } from '../../../srs/bin/apply-srs-update'
import { runBrowseTree } from '../../../srs/bin/browse-tree'
import { runDraftFromCodebase } from '../../../srs/bin/draft-from-codebase'
import { runDraftFromNotionPages } from '../../../srs/bin/draft-from-notion-pages'
import { parseArgs as evalArgs, runEvalSrs } from '../../../srs/bin/eval-srs'
import { runListVersions } from '../../../srs/bin/list-versions'
import { runNextIds } from '../../../srs/bin/next-ids'
import { parseArgs as normalizeArgs, runNormalize } from '../../../srs/bin/normalize'
import { parseArgs as resyncArgs, runResyncStory } from '../../../srs/bin/resync-story'
import { parseArgs as spawnArgs, runSpawn } from '../../../srs/bin/spawn'
import { parseArgs as validateArgs, runValidate } from '../../../srs/bin/validate'
import { runWriteSrs } from '../../../srs/bin/write-srs'
import type { SaaSFoundryManifest, WorkflowConfig } from '../../../types'
import { writeManifest } from '../../../utils'
import { boardToolRefusal } from '../../../utils/board-adapter-contract'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock
const mockedRefusal = boardToolRefusal as jest.MockedFunction<typeof boardToolRefusal>

const SITE = 'your-domain'
const JIRA_URL = `https://${SITE}.atlassian.net/browse/PROJ`
const GITHUB_URL = 'https://github.com/orgs/FakeOrg/projects/9'
const STATUSES = ['Backlog', 'In progress', 'AI testing', 'In review', 'Done']
const MAPPING = {
  statuses: Object.fromEntries(STATUSES.map((name, index) => [name, { id: String(10001 + index) }])),
  types: { 'sf-epic': { id: '10010' }, 'sf-story': { id: '10011' }, 'sf-task': { id: '10012' }, 'sf-issue': { id: '10013' } },
  subtaskType: { id: '10014' }
}
const KEY = { style: 'key', projectKey: 'PROJ' }
// What the CLI says while `sf workflow use` refuses Jira, and what it says from the day it does not
const LATER = 'Jira cannot be used yet: this CLI cannot set up a Jira project.'
const USE = 'Run `sf workflow use solo`.'
// What it says of a missing key, whether Jira can be selected or not: the command runs today (#1575)
const SET_KEY = 'Set the project key with `sf workflow set-ticket-key <KEY>`.'

function manifestOf(workflow: Record<string, unknown>): SaaSFoundryManifest {
  return {
    version: '1.6.0',
    generatedAt: '2026-12-26T00:00:00Z',
    structure: 'multirepo',
    projectName: 'acme',
    mainBranch: 'main',
    modules: { harness: { version: 1, managed: true }, advancedSkills: [] },
    workflow: { template: 'SaaSFoundry Solo', workingBranch: 'develop', prTargetBranch: 'develop', statuses: STATUSES.map((name) => ({ name })), issueTypes: [{ name: 'sf-task' }], ...workflow }
  } as unknown as SaaSFoundryManifest
}

const jiraManifest = (workflow: Record<string, unknown> = {}) => manifestOf({ tool: 'jira', projectUrl: JIRA_URL, jira: MAPPING, ticketKey: KEY, ...workflow })

/** An adapter that declares the contract, so that `sf status` reads past the refusal of an unsupported tool. */
async function installDeclaringAdapter(): Promise<void> {
  const declaration = JSON.stringify({ contract: 1, commands: ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children'], optional: {} })
  await mkdir('.claude/skills/sf-tool-jira', { recursive: true })
  await writeFile('.claude/skills/sf-tool-jira/jira-cli.sh', `#!/bin/bash\ncmd_capabilities() {\n  cat <<'JSON'\n${declaration}\nJSON\n}\ncase "$1" in\n  capabilities) cmd_capabilities ;;\nesac\n`)
}

describe('the site of a Jira project (#1577)', () => {
  let projectDir: string
  let originalCwd: string
  let originalExitCode: typeof process.exitCode
  let written: string[]
  let spies: jest.SpyInstance[]

  const save = (manifest: SaaSFoundryManifest) => writeFile('.saasfoundry.json', JSON.stringify(manifest, null, 2))
  const output = () => written.join('\n')
  const noSite = (text: string) => {
    expect(text).not.toBe('')
    expect(text.toLowerCase()).not.toContain(SITE)
    expect(text).not.toContain('atlassian.net')
  }
  /** What a command prints, on both outputs, and the code it exits with. */
  async function run(command: () => Promise<void>): Promise<{ text: string; code: number }> {
    written = []
    process.exitCode = undefined
    let code = 0
    await command().catch((error: Error) => {
      const exit = /^process\.exit\((\d+)\)$/.exec(error.message)
      if (!exit) throw error
      code = Number(exit[1])
    })
    return { text: output(), code: code || Number(process.exitCode ?? 0) }
  }

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-jira-site-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    originalExitCode = process.exitCode
    await mkdir(projectDir, { recursive: true })
    await mkdir(HOME_DIR, { recursive: true })
    process.chdir(projectDir)
    mockedPrompt.mockReset()
    mockedRefusal.mockImplementation(jest.requireActual('../../../utils/board-adapter-contract').boardToolRefusal)
    written = []
    const print = (...parts: unknown[]) => void written.push(parts.join(' '))
    spies = [
      ...(['log', 'error', 'warn'] as const).map((method) => jest.spyOn(console, method).mockImplementation(print)),
      jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        written.push(String(chunk))
        return true
      }) as never),
      jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`)
      }) as never)
    ]
  })

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore()
    process.chdir(originalCwd)
    process.exitCode = originalExitCode
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
    await rm(HOME_DIR, { recursive: true, force: true }).catch(() => {})
  })

  describe('a manifest that still holds the URL is read, and the site is in no output', () => {
    it.each([
      ['human', {}],
      ['json', { json: true }],
      ['agent-friendly', { agentFriendly: true }],
      ['claude-friendly', { claudeFriendly: true }]
    ])('sf status (%s)', async (_format, options) => {
      await save(jiraManifest())
      noSite((await run(() => statusCommand({ ...options, network: false }))).text)

      // Past the adapter check too, with and without what the project lacks
      await installDeclaringAdapter()
      noSite((await run(() => statusCommand({ ...options, network: false }))).text)
      await save(jiraManifest({ jira: undefined, ticketKey: undefined }))
      const { text } = await run(() => statusCommand({ ...options, network: false }))
      noSite(text)
      expect(text).toContain('no Jira mapping (workflow.jira is missing) and no Jira project key (workflow.ticketKey holds none)')
      expect(text).toContain(`${SET_KEY} ${LATER}`)
      expect(text).not.toContain('--project-url')
    })

    it('sf workflow show, which names the project by its key', async () => {
      await save(jiraManifest())
      const { text, code } = await run(() => workflowCommand('show'))
      noSite(text)
      expect(code).toBe(0)
      expect(text).toContain('Project key: PROJ')
      expect(text).not.toContain('Project URL')

      await save(jiraManifest({ ticketKey: undefined }))
      expect((await run(() => workflowCommand('show'))).text).toContain('Project key: not set')
    })

    it('sf workflow validate, which does not fail for the URL', async () => {
      await save(jiraManifest())
      const { text, code } = await run(() => workflowCommand('validate'))
      noSite(text)
      expect(code).toBe(0)
      expect(text).toContain('Checks the tool, project key, Jira mapping and branches recorded locally')
    })

    it('the generated instructions, from every caller, and they replace a section that showed it', async () => {
      const { workflow } = jiraManifest() as { workflow: WorkflowConfig }
      await writeFile('AGENTS.md', `# acme\n\n## Workflow System\n\n- **Project URL**: ${JIRA_URL}\n\n## Next\n`)

      await injectWorkflowSection({ targetPath: '.', workflow, projectUrl: workflow.projectUrl })
      const injected = await readFile('AGENTS.md', 'utf8')
      noSite(injected)
      expect(injected).toContain('- **Tool**: jira\n- **Project Key**: PROJ\n- **Working Branch**')

      await mergeHarnessUserFiles({ targetPath: '.', projectName: 'acme', version: '1.6.0', workflow })
      noSite(await readFile('AGENTS.md', 'utf8'))

      await injectWorkflowSection({ targetPath: '.', workflow: { ...workflow, ticketKey: undefined }, projectUrl: workflow.projectUrl })
      expect(await readFile('AGENTS.md', 'utf8')).toContain('- **Tool**: jira\n- **Working Branch**')
    })

    it('a feedback report', async () => {
      await save(jiraManifest())
      const body = formatBugBody({ title: 't', description: 'd', source: 'cli', cliVersion: '1.6.0', includeRepro: true }, await collectReproContext('1.6.0', projectDir))
      noSite(body)
      expect(body).toContain('"tool": "jira"')
    })

    it('the manifest of an app of a multirepo project, and the one of the root is left as it is', () => {
      const root = jiraManifest()
      const child = projectMultirepoChildManifest(root, 'api')
      noSite(JSON.stringify(child))
      expect(child.workflow).not.toHaveProperty('projectUrl')
      expect(child.workflow).toMatchObject({ tool: 'jira', jira: MAPPING, ticketKey: KEY })
      expect(root.workflow?.projectUrl).toBe(JIRA_URL)
    })
  })

  describe('a Project URL line left in the workflow section of the instructions', () => {
    const SECTION = `# acme\n\n- **Project URL**: of another section\n\n## Workflow System\n\n- **Tool**: jira\n- **Project URL**: ${JIRA_URL}\n\n## Next\n\n- **Project URL**: of another section\n`
    const siteCheck = async () => {
      const { text } = await run(() => statusCommand({ json: true, network: false }))
      noSite(text)
      return (JSON.parse(text) as { preconditions: { name: string; status: string; details?: string; remediation?: string }[] }).preconditions.find(({ name }) => name === 'jira-site')
    }

    it('is warned about by file and line, at the root and in the apps, until it is removed, and no file is rewritten', async () => {
      await save(jiraManifest({ projectUrl: undefined }))
      await mkdir('apps/acme-api', { recursive: true })
      await mkdir('apps/acme-web', { recursive: true })
      await writeFile('AGENTS.md', SECTION)
      await writeFile('apps/acme-api/AGENTS.md', SECTION.replace(/\n/g, '\r\n'))
      await writeFile('apps/acme-web/CLAUDE.md', SECTION)

      const check = await siteCheck()
      expect(check?.status).toBe('warn')
      expect(check?.remediation).toBe('Remove the `Project URL` line from `AGENTS.md` (line 8) and `apps/acme-api/AGENTS.md` (line 8) and `apps/acme-web/CLAUDE.md` (line 8).')
      expect(check?.details).not.toContain('workflow.projectUrl')
      expect(await readFile('AGENTS.md', 'utf8')).toBe(SECTION)
      for (const options of [{}, { agentFriendly: true }]) noSite((await run(() => statusCommand({ ...options, network: false }))).text)

      await save(jiraManifest())
      expect((await siteCheck())?.remediation).toMatch(/^Run `sf update`: it writes the project key and removes the URL\. Remove the `Project URL` line from `AGENTS.md`/)

      await save(jiraManifest({ projectUrl: undefined }))
      for (const file of ['AGENTS.md', 'apps/acme-api/AGENTS.md', 'apps/acme-web/CLAUDE.md']) await writeFile(file, SECTION.replace(`- **Project URL**: ${JIRA_URL}\n`, ''))
      expect((await siteCheck())?.status).toBe('ok')
    })

    it('and so is the URL an app still holds, when the root has none', async () => {
      await save(jiraManifest({ projectUrl: undefined }))
      for (const app of ['api', 'web']) await mkdir(`apps/acme-${app}`, { recursive: true })
      await writeFile('apps/acme-api/.saasfoundry.json', JSON.stringify(jiraManifest()))
      await writeFile('apps/acme-web/.saasfoundry.json', JSON.stringify(jiraManifest({ projectUrl: undefined })))
      const check = await siteCheck()
      expect(check?.status).toBe('warn')
      expect(check?.details).toContain('`workflow.projectUrl` of `apps/acme-api/.saasfoundry.json`')
      expect(check?.remediation).toBe('Remove `workflow.projectUrl` from `apps/acme-api/.saasfoundry.json`.')
    })

    it('is not looked for in a GitHub Projects project', async () => {
      await save(manifestOf({ tool: 'github-projects', projectUrl: GITHUB_URL }))
      await writeFile('AGENTS.md', SECTION)
      expect(await siteCheck()).toBeUndefined()
    })
  })

  describe('a manifest that is not valid JSON', () => {
    const BROKEN = `{ "projectName": "acme", "workflow": { "tool": "jira", "projectUrl": ${SITE}.atlassian.net } }`
    const SAID = '.saasfoundry.json is not valid JSON.'

    it.each([
      ['sf status', () => statusCommand({ network: false })],
      ['sf workflow show', () => workflowCommand('show')],
      ['sf workflow validate', () => workflowCommand('validate')]
    ])('%s says so, and quotes nothing of it', async (_name, command) => {
      await writeFile('.saasfoundry.json', BROKEN)
      const { text } = await run(command)
      expect(text).toContain(SAID)
      expect(text).not.toMatch(/your|Unexpected token/)
    })

    it('sf update, and what reads or writes the manifest, says so too', async () => {
      await writeFile('.saasfoundry.json', BROKEN)
      await expect(updateCommand({ dryRun: true, json: true })).rejects.toThrow(new Error(SAID))
      await expect(mutateProjectManifestSafe(projectDir, () => undefined)).rejects.toThrow(new Error(SAID))
      await expect(writeManifest(projectDir, {})).rejects.toThrow(new Error(SAID))
      await expect(readProjectRouting(projectDir)).rejects.toThrow(new Error(`.saasfoundry.json cannot be read: ${SAID}`))
    })

    it.each<[string, () => Promise<void>]>([
      ['status', () => securityStatusCommand()],
      ['status --json', () => securityStatusCommand({ json: true })],
      ['declare', () => securityDeclareCommand({ dryRun: true, json: true })],
      ['scan status', () => securityScanStatusCommand()],
      ['scan clear', () => securityScanClearCommand()],
      ['ticket', () => securityTicketCommand({ pr: '1', check: 'scan' })],
      ['ticket --json', () => securityTicketCommand({ pr: '1', check: 'scan', json: true })],
      ['unblock list', () => securityUnblockListCommand({ ticket: '2', fix: '3' })],
      ['unblock verify --json', () => securityUnblockVerifyCommand({ ticket: '2', fix: '3', json: true })]
    ])('sf security %s says so too', async (_name, command) => {
      await writeFile('.saasfoundry.json', BROKEN)
      const { text, code } = await run(command)
      expect(text).toContain(SAID)
      expect(text).not.toMatch(/your|Unexpected token/)
      expect(code).not.toBe(0)
    })

    const io = { stdout: (text: string) => void written.push(text), stderr: (text: string) => void written.push(text) }
    const manifestPath = '.saasfoundry.json'
    it.each<[string, () => Promise<number>]>([
      ['apply-srs-update', () => runApplyUpdate({ ...applyArgs(['--patch', 'patch.json']), manifestPath }, io as never)],
      ['browse-tree', () => runBrowseTree({ parentId: 'root', manifestPath })],
      ['draft-from-codebase', () => runDraftFromCodebase({ scanPath: '.', manifestPath })],
      ['draft-from-notion-pages', () => runDraftFromNotionPages({ pageIds: ['page'], manifestPath })],
      ['eval', () => runEvalSrs({ ...evalArgs([]), manifestPath })],
      ['list-versions', () => runListVersions({ manifestPath }, io)],
      ['next-ids', () => runNextIds({ manifestPath, feature: 'page', json: false }, io)],
      ['normalize', () => runNormalize({ ...normalizeArgs([]), manifestPath }, io as never)],
      ['resync-story', () => runResyncStory({ ...resyncArgs(['--fr', 'FR-ABC-001']), manifestPath }, io as never)],
      ['spawn', () => runSpawn({ ...spawnArgs(['--epic', 'page']), manifestPath })],
      ['validate', () => runValidate({ ...validateArgs([]), manifestPath })],
      ['write-srs', () => runWriteSrs({ specPath: 'spec.json', manifestPath, clearPendingIngestion: false })]
    ])('the SRS script %s names the file, and quotes nothing of it', async (_name, script) => {
      await writeFile('.saasfoundry.json', BROKEN)
      await writeFile('spec.json', '[]')
      await writeFile('patch.json', '{}')
      written = []
      spies.push(jest.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => written.push(String(chunk)) > 0) as never))
      await script().catch((error: Error) => written.push(error.message))
      expect(output()).toMatch(/failed to parse \S*\.saasfoundry\.json as JSON/)
      expect(output()).not.toMatch(/your|Unexpected token/)
    })
  })

  describe('what a Jira project lacks is its mapping or its key, never a URL', () => {
    const NO_MAPPING = 'No Jira mapping (workflow.jira is missing)'
    const NO_KEY = 'No Jira project key (workflow.ticketKey holds none)'
    it.each([
      ['nothing', {}, []],
      ['the mapping', { jira: undefined }, [NO_MAPPING]],
      ['the key', { ticketKey: undefined }, [NO_KEY]],
      ['the key, with number style', { ticketKey: { style: 'number' } }, [NO_KEY]],
      ['both', { jira: undefined, ticketKey: undefined }, [NO_MAPPING, NO_KEY]]
    ])('sf workflow validate: %s', async (_name, workflow, expected: string[]) => {
      await save(jiraManifest({ projectUrl: undefined, ...workflow }))
      const { text, code } = await run(() => workflowCommand('validate'))
      expect(code).toBe(expected.length > 0 ? 1 : 0)
      expect([NO_MAPPING, NO_KEY].filter((issue) => text.includes(issue))).toEqual(expected)
      expect(text.split(LATER).length - 1).toBe(expected.includes(NO_MAPPING) ? 1 : 0)
      expect(text.split(SET_KEY).length - 1).toBe(expected.includes(NO_KEY) ? 1 : 0)
      expect(text).not.toMatch(/--project-url|board attached|projectUrl/)
    })

    // A remediation names no command that is refused: this one runs with the real refusal of Jira, mapping or not, URL or not
    it.each([{}, { jira: undefined, projectUrl: undefined }])('the command named for a missing key runs on a Jira project (%j), and nothing is missing of the key after it', async (workflow) => {
      await save(jiraManifest({ ...workflow, ticketKey: undefined }))
      const set = await run(() => workflowCommand('set-ticket-key', 'PROJ'))
      expect(set.code).toBe(0)
      noSite(set.text)
      const { text } = await run(() => workflowCommand('validate'))
      expect(text).not.toContain(NO_KEY)
      expect(text).not.toContain(SET_KEY)
    })

    it('a key that does not hold is reported once, with the remediation of the field', async () => {
      await save(jiraManifest({ ticketKey: { style: 'key', projectKey: 'proj' } }))
      const { text } = await run(() => workflowCommand('validate'))
      expect(text).toContain('workflow.ticketKey.projectKey is not a project key')
      expect(text).not.toContain(NO_KEY)
    })
  })

  describe('sf workflow use on a Jira project, once its adapter can be selected', () => {
    let isTTY: boolean
    const onTerminal = (value: boolean) => Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true })
    const manifestWorkflow = async () => JSON.parse(await readFile('.saasfoundry.json', 'utf8')).workflow

    beforeEach(() => {
      isTTY = process.stdin.isTTY
      onTerminal(true)
      mockedRefusal.mockReturnValue(undefined)
    })
    afterEach(() => onTerminal(isTTY))

    it('asks for no URL on a terminal, and does not keep the one of the manifest', async () => {
      await save(jiraManifest())
      await writeFile('AGENTS.md', '# acme\n')
      const { text, code } = await run(() => workflowCommand('use', 'solo'))

      expect(code).toBe(0)
      expect(mockedPrompt).not.toHaveBeenCalled()
      noSite(text)
      expect(text).not.toContain('The Jira project is not set up')
      noSite(await readFile('.saasfoundry.json', 'utf8'))
      noSite(await readFile('AGENTS.md', 'utf8'))
      expect(await manifestWorkflow()).toMatchObject({ tool: 'jira', jira: MAPPING, ticketKey: KEY })
    })

    it('writes no URL in the block, even one it is given', () => {
      const { workflow } = jiraManifest()
      const template = { name: 'SaaSFoundry Solo', workingBranch: 'develop', prTargetBranch: 'develop' }
      expect(workflowAfterUse(workflow, { ...template, tool: 'jira' } as never, 'solo', JIRA_URL).projectUrl).toBeUndefined()
      expect(workflowAfterUse(workflow, { ...template, tool: 'github-projects' } as never, 'solo', GITHUB_URL).projectUrl).toBe(GITHUB_URL)
    })

    it('says what is missing when the project has no mapping', async () => {
      await save(jiraManifest({ projectUrl: undefined, jira: undefined }))
      const { text } = await run(() => workflowCommand('use', 'solo'))
      expect(text).toContain('⚠️  The Jira project is not set up: no Jira mapping (workflow.jira is missing).')
      expect(text).toContain(USE)
      expect(text).not.toContain(LATER)
    })

    it('names the command in sf workflow validate and in sf status too, and in the refusal of --create-board by sf new', async () => {
      await installDeclaringAdapter()
      await save(jiraManifest({ projectUrl: undefined, jira: undefined, ticketKey: undefined }))
      const validate = await run(() => workflowCommand('validate'))
      expect(validate.text.split(USE).length - 1).toBe(1)
      const status = await run(() => statusCommand({ agentFriendly: true, network: false }))
      expect(status.text).toContain(`${SET_KEY} ${USE}`)
      expect(validate.text + status.text).not.toContain(LATER)

      expect(() => buildPrefillFromOptions({ workflow: 'solo', tracker: 'jira', createBoard: true })).toThrow(
        '--create-board creates a GitHub Projects board, not a jira one. Run `sf workflow use <template>`.'
      )
      expect(() => buildPrefillFromOptions({ workflow: 'solo', tracker: 'notion', createBoard: true })).toThrow('not a notion one: pass --project-url <url> for an existing notion board.')
    })

    it.each([
      [['--project-url', JIRA_URL], '--project-url: a Jira project is not attached by its URL'],
      [['--create-board'], '--create-board creates a GitHub Projects board, not a jira one. Run `sf workflow use <template>`.']
    ])('refuses %j, writes nothing and does not repeat the URL', async (flags, message) => {
      await save(jiraManifest({ projectUrl: undefined }))
      const before = await readFile('.saasfoundry.json', 'utf8')
      const { text, code } = await run(() => workflowCommand('use', 'solo', ...flags))
      expect(code).toBe(1)
      expect(text).toContain(message)
      noSite(text)
      expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
    })
  })

  it('sf workflow use still refuses Jira while its adapter declares no contract, and shows no site', async () => {
    await save(jiraManifest())
    const before = await readFile('.saasfoundry.json', 'utf8')
    const { text, code } = await run(() => workflowCommand('use', 'solo'))
    expect(code).toBe(1)
    expect(text).toContain('which cannot be used yet')
    noSite(text)
    expect(await readFile('.saasfoundry.json', 'utf8')).toBe(before)
  })

  // The tool says nothing of the URL beside it: one of Jira can stay there after a change of tool
  describe.each([JIRA_URL, 'https://someone@jira.your-domain.example/browse/PROJ'])('a GitHub Projects project whose URL is a Jira one (%s)', (projectUrl) => {
    it.each<[string, () => Promise<void>]>([
      ['sf status', () => statusCommand({ network: false })],
      ['sf status --json', () => statusCommand({ json: true, network: false })],
      ['sf status --agent-friendly', () => statusCommand({ agentFriendly: true, network: false })],
      ['sf workflow show', () => workflowCommand('show')],
      ['sf workflow validate', () => workflowCommand('validate')],
      ['sf update --dry-run', () => updateCommand({ dryRun: true })],
      ['sf update --dry-run --json', () => updateCommand({ dryRun: true, json: true })],
      [
        'a feedback report',
        async () => void written.push(formatBugBody({ title: 't', description: 'd', source: 'cli', cliVersion: '1.6.0', includeRepro: true }, await collectReproContext('1.6.0', projectDir)))
      ]
    ])('%s does not show it', async (_name, command) => {
      mockedPrompt.mockResolvedValue({ selectedModules: [] })
      await writeFile('AGENTS.md', '# acme\n')
      await save({ ...manifestOf({ tool: 'github-projects', projectUrl }), manifestVersion: 5, structure: 'cli' } as SaaSFoundryManifest)
      noSite((await run(command)).text)
      expect(await readFile('AGENTS.md', 'utf8')).not.toContain(SITE)
    })
  })

  describe('a GitHub Projects project is as before', () => {
    const github = (workflow: Record<string, unknown> = {}) => manifestOf({ tool: 'github-projects', projectUrl: GITHUB_URL, ...workflow })

    it('shows its board, in the command and in the instructions, and copies it to the apps', async () => {
      await save(github())
      const { text } = await run(() => workflowCommand('show'))
      expect(text).toContain(`Project URL: ${GITHUB_URL}`)
      expect(text).not.toContain('Project key')

      const { workflow } = github() as { workflow: WorkflowConfig }
      await writeFile('AGENTS.md', '# acme\n')
      await injectWorkflowSection({ targetPath: '.', workflow, projectUrl: workflow.projectUrl })
      expect(await readFile('AGENTS.md', 'utf8')).toContain(`- **Tool**: GitHub Projects\n- **Project URL**: ${GITHUB_URL}\n- **Working Branch**`)
      expect(projectMultirepoChildManifest(github(), 'web').workflow).toEqual(github().workflow)
    })

    it('is told of a missing board in the same words, and gets no Jira check', async () => {
      await save(github({ projectUrl: undefined }))
      const validate = await run(() => workflowCommand('validate'))
      expect(validate.code).toBe(1)
      expect(validate.text).toContain('Checks the tool, board URL and branches recorded locally; the remote board is not queried.')
      expect(validate.text).toContain('  - No github-projects board attached (workflow.projectUrl is empty)')
      expect(validate.text).not.toContain('Jira')

      const status = JSON.parse((await run(() => statusCommand({ json: true, network: false }))).text) as { preconditions: { name: string; details: string }[] }
      expect(status.preconditions.map(({ name }) => name)).not.toContain('jira-site')
      expect(status.preconditions.find(({ name }) => name === 'workflow')?.details).toBe('tool: github-projects, no board attached (workflow.projectUrl is empty)')
    })
  })
})
