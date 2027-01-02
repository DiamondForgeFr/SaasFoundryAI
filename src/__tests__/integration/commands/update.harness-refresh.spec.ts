import { existsSync } from 'fs'
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

import { SaaSFoundryManifest, manifestSchemaUrl } from '../../../types'
import { hashFileContent } from '../../../utils'
import { SRS_INTENT_HOOK_COMMAND } from '../../../utils/claude-settings'
import { version as cliVersion } from '../../../../package.json'
import { spawnSync } from '../../helpers/bounded-child'
import { creationGhShim } from '../../helpers/creation-scripts'

jest.mock('inquirer')

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('../../../prompts/update.prompts', () => ({
  ...jest.requireActual('../../../prompts/update.prompts'),
  getModuleSelections: jest.fn().mockResolvedValue([]),
  getEmailModuleCredentials: jest.fn(),
  getStorageModuleConfig: jest.fn(),
  getSkillCredentials: jest.fn()
}))

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

import { updateCommand } from '../../../commands/update'
import { harnessInstallerMeta, installHarness } from '../../../installers/harness.installer'
import { installSrsSkill } from '../../../installers/srs-skill.installer'
import { workflowConfigFromPreset } from '../../../prompts/workflow.prompts'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const FRESH_VERSION = '0.9.0-test'

// FLOW 1b (#451): harness-only manifests refresh their deposits through the
// same three-way merge as scaffold templates — in-place when untouched,
// sidecar when user-edited, user files outside the sf- scope never touched.
describe('updateCommand — harness deposits refresh (FLOW 1b)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  const manifestPath = () => join(projectDir, '.saasfoundry.json')

  const writeManifest = async (overrides: Partial<SaaSFoundryManifest>) => {
    const manifest: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: 2,
      version: FRESH_VERSION,
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'acme',
      mainBranch: 'main',
      ...overrides
    }
    await writeFile(manifestPath(), JSON.stringify(manifest, null, 2))
    return manifest
  }

  const readManifest = async () => JSON.parse(await readFile(manifestPath(), 'utf8'))

  /** Real harness install + hash baseline, as `sf new --profile harness` leaves it. */
  const installTrackedHarness = async () => {
    await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    return computeHarnessFileHashes(projectDir)
  }

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-harness-refresh-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    process.chdir(projectDir)

    jest.clearAllMocks()
    mockedPrompt.mockImplementation(((_q: unknown, answers: Record<string, unknown>) => Promise.resolve({ adoptHarness: true, ...(answers ?? {}) })) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(async () => {
    logSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
  })

  it('updates an untouched deposit in place and bumps version + baseline', async () => {
    const hashes = await installTrackedHarness()

    // Simulate an outdated deposit: the file on disk AND the baseline carry
    // the old template content; the current CLI templates differ.
    const stalePath = '.claude/skills/sf-git-commit/SKILL.md'
    await writeFile(join(projectDir, stalePath), 'old template content\n')
    hashes[stalePath] = hashFileContent('old template content\n')
    await writeManifest({ modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const refreshed = await readFile(join(projectDir, stalePath), 'utf8')
    expect(refreshed).not.toBe('old template content\n')

    const manifest = await readManifest()
    expect(manifest.version).toBe(cliVersion)
    expect(manifest.modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
    expect(manifest.fileHashes[stalePath]).toBe(hashFileContent(refreshed))
  })

  // #1341: a Solo project installed before #1354 received the Team wording of the nature guard. The refresh must bring
  // the Solo rule to both copies an agent reads, the Claude Code skill and the shared `.agents` one, with no migration.
  it('brings the Solo nature-guard wording to the untouched sf-workflow skill of a Solo project (#1341)', async () => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    const agents: ('claude-code' | 'codex')[] = ['claude-code', 'codex']
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION, workflow, agents })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    const hashes = { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes }

    // What a pre-#1354 CLI deposited: the Team requirement with no preset condition, on disk and as the baseline.
    const stale = '- **Nature guard** on `→ In Review` from `AI Testing` — requires `nature:internal`.\n'
    const copies = ['.claude/skills/sf-workflow/SKILL.md', '.agents/skills/sf-workflow/SKILL.md']
    for (const copy of copies) {
      await writeFile(join(projectDir, copy), stale)
      hashes[copy] = hashFileContent(stale)
    }
    await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents } }, workflow, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    for (const copy of copies) {
      const refreshed = (await readFile(join(projectDir, copy), 'utf8')).replace(/\s+/g, ' ')
      expect({ copy, solo: refreshed.includes('a workflow without that status (Solo) asks for no label') }).toEqual({ copy, solo: true })
      expect({ copy, unconditional: refreshed.includes('requires `nature:internal`') }).toEqual({ copy, unconditional: false })
      expect(existsSync(join(projectDir, `${copy}.saasfoundry.new`))).toBe(false)
      expect(manifest.fileHashes[copy]).toBe(hashFileContent(await readFile(join(projectDir, copy), 'utf8')))
    }
  })

  // #1513: the pull request commands moved from the board script to the workflow skill. A project one version behind has them in
  // the board script and no `github-pr-cli.sh`: the refresh adds the script (a new file of the workflow skill, in both copies an agent
  // reads), and brings the board script to its shims, which forward to it. It is a refresh and no migration: nothing is renamed,
  // split or removed, and the shims keep every command that was called before.
  it('gives a project one version behind the pull request script, and its refreshed board script forwards to it (#1513)', async () => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    const agents: ('claude-code' | 'codex')[] = ['claude-code', 'codex']
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION, workflow, agents })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    const hashes: Record<string, string> = { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes }

    // What the previous release deposited: no `github-pr-cli.sh`, and a board script whose pull request commands are its own
    const script = '.claude/skills/sf-workflow/github-pr-cli.sh'
    const shared = '.agents/skills/sf-workflow/github-pr-cli.sh'
    const board = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
    const sharedBoard = '.agents/skills/sf-tool-github-projects/github-projects-cli.sh'
    expect(existsSync(join(projectDir, board))).toBe(true)
    for (const added of [script, shared]) {
      await rm(join(projectDir, added), { force: true })
      delete hashes[added]
    }
    const previous = '#!/bin/bash\n# the board script of the previous release, with the pull request commands inside\n'
    for (const old of [board, sharedBoard]) {
      await writeFile(join(projectDir, old), previous, { mode: 0o755 })
      hashes[old] = hashFileContent(previous)
    }
    await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion - 1, managed: true, agents } }, workflow, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    const template = await readFile(join(__dirname, '../../../../scaffolds/skills-templates/workflow/github-pr-cli.sh'), 'utf8')
    for (const added of [script, shared]) {
      expect({ added, content: await readFile(join(projectDir, added), 'utf8') }).toEqual({ added, content: template })
      expect({ added, executable: (await stat(join(projectDir, added))).mode & 0o111 }).toEqual({ added, executable: 0o111 })
      expect(manifest.fileHashes[added]).toBe(hashFileContent(template))
    }
    // The board script is refreshed in place, to the shims: no sidecar, since nobody had edited it
    const shim = await readFile(join(projectDir, board), 'utf8')
    expect(shim).toBe(await readFile(join(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh'), 'utf8'))
    expect(shim).toContain('forward_pull_request_command')
    expect(existsSync(join(projectDir, `${board}.saasfoundry.new`))).toBe(false)
    expect(manifest.modules.harness.version).toBe(harnessInstallerMeta.currentVersion)

    // What an agent or a habit still calls works: the shim reaches the refreshed script, which answers its own usage
    const ran = spawnSync('/bin/bash', [join(projectDir, board), 'create-pr'], { cwd: projectDir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
    expect(ran.status).toBe(1)
    expect(ran.stderr).toContain('github-pr-cli.sh create-pr <ticket-number>')
  })

  // #1585: the scripts that showed their token in the arguments of curl reach a project through the refresh, with no migration: same files, same commands.
  // #1666: so do the ones that ran their arguments as Python code.
  it('replaces the tool scripts that exposed their token or ran their arguments, and puts the new one beside a script the project edited (#1585, #1666)', async () => {
    const { workflow } = workflowConfigFromPreset('solo', 'linear')
    const advancedSkills = ['atlassian', 'figma', 'context7', 'notion']
    await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION, workflow, advancedSkills })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    const hashes = await computeHarnessFileHashes(projectDir)
    const template = (tool: string) => readFile(join(__dirname, '../../../../scaffolds/skills-templates', tool, `${tool.replace(/^.*[/-]/, '')}-cli.sh`), 'utf8')
    const scripts: Record<string, string> = {}
    for (const tool of ['optional/sf-tool-atlassian', 'optional/sf-tool-figma', 'optional/sf-tool-context7', 'tools/notion', 'tools/linear']) {
      const name = tool.replace(/^.*[/-]/, '')
      scripts[`.claude/skills/sf-tool-${name}/${name}-cli.sh`] = await template(tool)
    }
    const previous = '#!/usr/bin/env bash\nsource .env\ncurl -H "Authorization: $TOKEN" https://api.example.com\n'
    for (const path of Object.keys(scripts)) {
      await writeFile(join(projectDir, path), previous, { mode: 0o755 })
      hashes[path] = hashFileContent(previous)
    }
    const edited = '.claude/skills/sf-tool-figma/figma-cli.sh'
    await writeFile(join(projectDir, edited), `${previous}# ours\n`)
    await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true }, advancedSkills }, workflow, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    for (const [path, content] of Object.entries(scripts)) {
      const at = path === edited ? `${path}.saasfoundry.new` : path
      expect({ at, content: await readFile(join(projectDir, at), 'utf8') }).toEqual({ at, content })
    }
    expect(await readFile(join(projectDir, edited), 'utf8')).toBe(`${previous}# ours\n`)
  })

  // #1543: the rules of ticket creation moved from the board script to `ticket-rules.sh` of the workflow skill, which `workflow-cli.sh` applies before it calls
  // the board script. It is a refresh and no migration: nothing is renamed, split or removed, the new file is deposited with the workflow skill, and the two
  // scripts that changed are refreshed together. A project edits one of the two scripts now and then; its copy is kept, with the new one beside it as a
  // sidecar, and what runs then is one new script and one old one. Neither pair may create a ticket without the rules.
  describe('the rules of ticket creation, a refresh behind (#1543)', () => {
    const WORKFLOW_SCRIPT = '.claude/skills/sf-workflow/workflow-cli.sh'
    const RULES = '.claude/skills/sf-workflow/ticket-rules.sh'
    const BOARD = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
    const SHARED = (file: string) => file.replace('.claude/', '.agents/')
    const TEMPLATES = join(__dirname, '../../../../scaffolds/skills-templates')
    const SRS = { enabled: true, backend: 'notion' as const }

    /** A project of the previous release: the harness installed, the rules file not there, and the manifest of a Solo project on GitHub Projects. */
    const previousRelease = async (extra: Partial<SaaSFoundryManifest> = {}) => {
      const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
      const agents: ('claude-code' | 'codex')[] = ['claude-code', 'codex']
      const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION, workflow, agents })
      const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
      const hashes: Record<string, string> = { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes }
      for (const added of [RULES, SHARED(RULES)]) {
        await rm(join(projectDir, added), { force: true })
        delete hashes[added]
      }
      const manifest = {
        modules: { harness: { version: harnessInstallerMeta.currentVersion - 1, managed: true, agents } },
        workflow: { ...workflow, projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' },
        fileHashes: hashes
      }
      return { hashes, manifest: { ...manifest, ...extra } as Partial<SaaSFoundryManifest> }
    }

    /** What the previous release deposited as a script, edited by the project: it is the project's own copy, so the refresh keeps it. */
    const editedCopy = async (file: string, content: string, hashes: Record<string, string>) => {
      const baseline = hashFileContent(`${content}# the deposit of the previous release\n`)
      for (const copy of [file, SHARED(file)]) {
        await writeFile(join(projectDir, copy), content, { mode: 0o755 })
        hashes[copy] = baseline
      }
    }

    const withGh = async () => {
      await mkdir(join(projectDir, 'bin'), { recursive: true })
      const log = join(projectDir, 'gh-calls.log')
      await writeFile(join(projectDir, 'bin/gh'), creationGhShim(log), { mode: 0o755 })
      return { log, env: { ...process.env, PATH: `${join(projectDir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: join(projectDir, 'cache'), NO_COLOR: '1' } }
    }
    const created = async (log: string): Promise<boolean> => (await readFile(log, 'utf8').catch(() => '')).split('\n').some((call) => call.startsWith('issue create'))
    const runScript = (script: string, args: string[], env: NodeJS.ProcessEnv) => spawnSync('/bin/bash', [join(projectDir, script), ...args], { cwd: projectDir, encoding: 'utf8', env })

    it('gives a project one version behind the rules file, and the two scripts that apply it, and a ticket is created through them', async () => {
      const { hashes, manifest } = await previousRelease()
      const previous = '#!/bin/bash\n# a script of the previous release, with the rules of creation inside\n'
      for (const old of [WORKFLOW_SCRIPT, SHARED(WORKFLOW_SCRIPT), BOARD, SHARED(BOARD)]) {
        await writeFile(join(projectDir, old), previous, { mode: 0o755 })
        hashes[old] = hashFileContent(previous)
      }
      await writeManifest(manifest)

      await updateCommand({ nonInteractive: true })

      const after = await readManifest()
      const template = await readFile(join(TEMPLATES, 'workflow/ticket-rules.sh'), 'utf8')
      for (const added of [RULES, SHARED(RULES)]) {
        expect({ added, content: await readFile(join(projectDir, added), 'utf8') }).toEqual({ added, content: template })
        expect(after.fileHashes[added]).toBe(hashFileContent(template))
      }
      for (const [copy, source] of [
        [WORKFLOW_SCRIPT, 'workflow/workflow-cli.sh'],
        [BOARD, 'tools/github-projects/github-projects-cli.sh']
      ]) {
        expect({ copy, content: await readFile(join(projectDir, copy), 'utf8') }).toEqual({ copy, content: await readFile(join(TEMPLATES, source), 'utf8') })
        expect(existsSync(join(projectDir, `${copy}.saasfoundry.new`))).toBe(false)
      }

      const { log, env } = await withGh()
      const ran = runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env)
      expect(ran.status).toBe(0)
      expect(await created(log)).toBe(true)
      // The habit of calling the board script is told where the entry point is, and creates nothing
      const direct = runScript(BOARD, ['create-epic', 'Exports - v2'], env)
      expect(direct.status).toBe(2)
      expect(direct.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh create-epic')
    })

    it('keeps a board script the project edited, and the refreshed workflow script still applies the rules in front of it', async () => {
      const { hashes, manifest } = await previousRelease({ tools: { srs: SRS } })
      // An adapter of the previous release that the project edited: it declares no contract, takes no marker, and records what it is handed
      const edited = '#!/bin/bash\n[ "$1" = capabilities ] && exit 1\necho "old adapter: $*" >> "$(dirname "$0")/calls.log"\necho "https://github.com/FakeOrg/FakeRepo/issues/12"\n'
      await editedCopy(BOARD, edited, hashes)
      await writeManifest(manifest)

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(projectDir, BOARD), 'utf8')).toBe(edited)
      expect(await readFile(join(projectDir, `${BOARD}.saasfoundry.new`), 'utf8')).toBe(await readFile(join(TEMPLATES, 'tools/github-projects/github-projects-cli.sh'), 'utf8'))
      expect(await readFile(join(projectDir, WORKFLOW_SCRIPT), 'utf8')).toBe(await readFile(join(TEMPLATES, 'workflow/workflow-cli.sh'), 'utf8'))
      expect(existsSync(join(projectDir, RULES))).toBe(true)

      const { env } = await withGh()
      const adapterLog = join(projectDir, '.claude/skills/sf-tool-github-projects/calls.log')
      // rule 8 is applied by the refreshed workflow script: an SRS project is refused a story before the old adapter is called
      const refused = runScript(WORKFLOW_SCRIPT, ['create-ticket', 'story', 'Export the list as CSV'], env)
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
      expect(existsSync(adapterLog)).toBe(false)
      // and a ticket the rules let through is created by it, with a notice that its adapter predates the contract
      const allowed = runScript(WORKFLOW_SCRIPT, ['create-ticket', 'issue', 'Login fails on Safari'], env)
      expect(allowed.status).toBe(0)
      expect(allowed.stderr).toContain('predates the adapter contract')
      expect(await readFile(adapterLog, 'utf8')).toBe('old adapter: create-ticket issue Login fails on Safari\n')
    })

    it('keeps a workflow script the project edited: the refreshed board script then refuses a creation, says what to do, and the merge makes it work', async () => {
      const { hashes, manifest } = await previousRelease()
      // A workflow script of the previous release that the project edited: it sends the creation straight to the board script, as the previous release did
      const edited = '#!/bin/bash\nexec "$(dirname "$0")/../sf-tool-github-projects/github-projects-cli.sh" "$@"\n'
      await editedCopy(WORKFLOW_SCRIPT, edited, hashes)
      await writeManifest(manifest)

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(projectDir, WORKFLOW_SCRIPT), 'utf8')).toBe(edited)
      const sidecar = join(projectDir, `${WORKFLOW_SCRIPT}.saasfoundry.new`)
      expect(await readFile(sidecar, 'utf8')).toBe(await readFile(join(TEMPLATES, 'workflow/workflow-cli.sh'), 'utf8'))
      expect(await readFile(join(projectDir, BOARD), 'utf8')).toBe(await readFile(join(TEMPLATES, 'tools/github-projects/github-projects-cli.sh'), 'utf8'))

      const { log, env } = await withGh()
      const refused = runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env)
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain('✗ create-epic is not run on the board script')
      expect(refused.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh create-epic Exports\\ -\\ v1')
      expect(refused.stderr).toContain('refresh the skills with `sf update`')
      expect(refused.stderr).toContain('.saasfoundry.new')
      expect(await created(log)).toBe(false)

      // The developer merges the sidecar, as the message says: the creation goes through the rules
      await writeFile(join(projectDir, WORKFLOW_SCRIPT), await readFile(sidecar, 'utf8'), { mode: 0o755 })
      const merged = runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env)
      expect(merged.status).toBe(0)
      expect(await created(log)).toBe(true)
    })

    // A project that holds the board skill and no workflow skill: the board script cannot name a workflow-cli.sh that is not there. It says to install the
    // workflow skill with `sf update`, and this is the check that the command it names does it.
    it('tells a project with the board skill alone to run `sf update`, which deposits the workflow skill, and then the creation goes through', async () => {
      const { hashes, manifest } = await previousRelease()
      for (const gone of ['.claude/skills/sf-workflow', '.agents/skills/sf-workflow']) {
        await rm(join(projectDir, gone), { recursive: true, force: true })
        for (const path of Object.keys(hashes)) if (path.startsWith(`${gone}/`)) delete hashes[path]
      }
      await writeManifest(manifest)
      const { log, env } = await withGh()

      const alone = runScript(BOARD, ['create-epic', 'Exports - v1'], env)
      expect(alone.status).toBe(2)
      expect(alone.stderr).toContain('The workflow skill is not installed next to this tool skill')
      expect(alone.stderr).toContain('Install it with `sf update`')
      expect(alone.stderr).not.toContain('Run: ')
      expect(existsSync(join(projectDir, WORKFLOW_SCRIPT))).toBe(false)

      await updateCommand({ nonInteractive: true })

      for (const deposited of [WORKFLOW_SCRIPT, RULES, SHARED(WORKFLOW_SCRIPT), SHARED(RULES)]) {
        expect({ deposited, exists: existsSync(join(projectDir, deposited)) }).toEqual({ deposited, exists: true })
      }
      const ran = runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env)
      expect(ran.status).toBe(0)
      expect(await created(log)).toBe(true)
    })

    // #1575: the workflow and pull request scripts read tickets through `lib/ticket-key.sh`, and refuse without it, naming `sf update`.
    const TICKET_KEY = '.claude/skills/sf-workflow/lib/ticket-key.sh'
    const PULL_REQUESTS = '.claude/skills/sf-workflow/github-pr-cli.sh'

    it('restores the ticket key grammar that the refusal of the scripts sends to `sf update` for (#1575)', async () => {
      const { hashes, manifest } = await previousRelease()
      for (const gone of [TICKET_KEY, SHARED(TICKET_KEY)]) {
        await rm(join(projectDir, gone), { force: true })
        delete hashes[gone]
      }
      await writeManifest(manifest)
      const { log, env } = await withGh()

      const without = runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env)
      expect(without.status).toBe(2)
      expect(without.stderr).toContain('Run: sf update')
      expect(await created(log)).toBe(false)

      await updateCommand({ nonInteractive: true })

      const template = await readFile(join(TEMPLATES, 'workflow/lib/ticket-key.sh'), 'utf8')
      const after = await readManifest()
      for (const added of [TICKET_KEY, SHARED(TICKET_KEY)]) {
        expect({ added, content: await readFile(join(projectDir, added), 'utf8') }).toEqual({ added, content: template })
        expect(after.fileHashes[added]).toBe(hashFileContent(template))
      }
      expect(runScript(WORKFLOW_SCRIPT, ['create-epic', 'Exports - v1'], env).status).toBe(0)
      expect(await created(log)).toBe(true)
    })

    it('runs the refreshed pull request script behind a workflow script the project edited (#1575)', async () => {
      const { hashes, manifest } = await previousRelease()
      const edited = '#!/bin/bash\nexec /bin/bash "$(dirname "$0")/github-pr-cli.sh" "$@"\n'
      await editedCopy(WORKFLOW_SCRIPT, edited, hashes)
      await writeManifest(manifest)

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(projectDir, WORKFLOW_SCRIPT), 'utf8')).toBe(edited)
      expect(existsSync(join(projectDir, `${WORKFLOW_SCRIPT}.saasfoundry.new`))).toBe(true)
      expect(await readFile(join(projectDir, PULL_REQUESTS), 'utf8')).toBe(await readFile(join(TEMPLATES, 'workflow/github-pr-cli.sh'), 'utf8'))
      const { env } = await withGh()
      const refused = runScript(WORKFLOW_SCRIPT, ['ready-pr', '#12'], env)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Error: ticket must be a positive issue number.')
    })
  })

  it('gives a harness without an agents list its Claude Code tier agents, and leaves its other instruction files alone (#929)', async () => {
    const hashes = await installTrackedHarness()
    await rm(join(projectDir, '.claude/agents'), { recursive: true, force: true })
    await writeFile(join(projectDir, 'AGENTS.md'), 'Team instructions, no generated region.\n')
    await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const tier = await readFile(join(projectDir, '.claude/agents/sf-fix.md'), 'utf8')
    expect(tier).toContain('model: opus')
    expect(existsSync(join(projectDir, '.codex/agents'))).toBe(false)
    expect((await readManifest()).fileHashes['.claude/agents/sf-fix.md']).toBe(hashFileContent(tier))
    expect(await readFile(join(projectDir, 'AGENTS.md'), 'utf8')).toBe('Team instructions, no generated region.\n')
  })

  // #1516, AC-6: the Claude Code tier agents are the same files at the same paths with another text, so the refresh that every project
  // already runs carries the alias: an untouched file is rewritten, an edited one keeps its edit and gets a sidecar, and nothing migrates
  describe('a project whose Claude Code tier agents still pin a version (#1516)', () => {
    /** What a CLI before #1516 deposited for a tier of that family: the version in `model:` and in the description. */
    const asPinned = (content: string, family: string, version: string) =>
      content.replace(`the version of the ${family} family that Claude Code resolves`, version).replace(`model: ${family}\n`, `model: ${version}\n`)

    it('rewrites an untouched tier agent with the alias, and leaves a sidecar next to an edited one', async () => {
      const hashes = await installTrackedHarness()
      const read = (path: string) => readFile(join(projectDir, path), 'utf8')
      const fixPath = '.claude/agents/sf-fix.md'
      const planPath = '.claude/agents/sf-plan.md'
      const buildPath = '.claude/agents/sf-build.md'
      const current = { fix: await read(fixPath), plan: await read(planPath), build: await read(buildPath) }
      // sf-fix is what the earlier CLI wrote, untouched; sf-plan is that file with a line the team added; sf-build is already current
      const fixOld = asPinned(current.fix, 'opus', 'claude-opus-5-5')
      const planOld = asPinned(current.plan, 'opus', 'claude-opus-5-5')
      expect(fixOld).toContain('model: claude-opus-5-5')
      expect(fixOld).not.toBe(current.fix)
      const edited = `${planOld}\nOur own rule: ask before touching the billing module.\n`
      await writeFile(join(projectDir, fixPath), fixOld)
      await writeFile(join(projectDir, planPath), edited)
      hashes[fixPath] = hashFileContent(fixOld)
      hashes[planPath] = hashFileContent(planOld)
      const harness = { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code'] as 'claude-code'[] }
      await writeManifest({ modules: { harness }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      // Untouched: rewritten with the family alias, its description says the tier runs the version Claude Code resolves, and its baseline follows
      expect(await read(fixPath)).toBe(current.fix)
      expect(await read(fixPath)).toContain('model: opus')
      expect(await read(fixPath)).toContain('the version of the opus family that Claude Code resolves')
      const manifest = await readManifest()
      expect(manifest.fileHashes[fixPath]).toBe(hashFileContent(current.fix))
      // Edited: the file is the team's, the alias is beside it
      expect(await read(planPath)).toBe(edited)
      expect(await read(`${planPath}.saasfoundry.new`)).toBe(current.plan)
      expect(manifest.fileHashes[planPath]).toBe(hashFileContent(planOld))
      // Current already: nothing to do
      expect(await read(buildPath)).toBe(current.build)
      expect(existsSync(join(projectDir, `${buildPath}.saasfoundry.new`))).toBe(false)
      // No migration: the harness block stays what it was, at the version it was, and no module migration ran for it
      expect(manifest.modules.harness).toEqual(harness)
    })
  })

  // #1520, FR-AEX-020 AC-5: the new allocation reaches a project as the same file at the same path with another text, so no migration
  describe('a project whose edit tier agent still names haiku (#1520)', () => {
    const editPath = '.claude/agents/sf-edit.md'
    /** What a CLI before #1520 deposited for the edit tier: haiku at high effort, in the frontmatter and in the description. */
    const asHaiku = (content: string) =>
      content
        .replace('the version of the sonnet family that Claude Code resolves, at medium effort', 'the version of the haiku family that Claude Code resolves, at high effort')
        .replace('model: sonnet\neffort: medium\n', 'model: haiku\neffort: high\n')
    const read = (path: string) => readFile(join(projectDir, path), 'utf8')
    /** A project on that file, with `extra` added by the team since it was deposited. */
    async function onHaiku(extra: string): Promise<{ current: string; old: string; onDisk: string }> {
      const hashes = await installTrackedHarness()
      const current = await read(editPath)
      expect(current).toContain('model: sonnet\neffort: medium\n')
      const old = asHaiku(current)
      expect(old).toContain('model: haiku\neffort: high\n')
      expect(old).toContain('the version of the haiku family that Claude Code resolves, at high effort')
      await writeFile(join(projectDir, editPath), old + extra)
      hashes[editPath] = hashFileContent(old)
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code'] } }, workflow: { tool: 'none' }, fileHashes: hashes })
      return { current, old, onDisk: old + extra }
    }

    it('rewrites the untouched file with sonnet, without a module migration', async () => {
      const { current } = await onHaiku('')

      await updateCommand({ nonInteractive: true })

      expect(await read(editPath)).toBe(current)
      const manifest = await readManifest()
      expect(manifest.fileHashes[editPath]).toBe(hashFileContent(current))
      expect(manifest.modules.harness).toEqual({ version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code'] })
    })

    it('keeps an edited file and puts the sonnet one beside it', async () => {
      const { current, old, onDisk } = await onHaiku('\nOur own rule: ask before touching the billing module.\n')

      await updateCommand({ nonInteractive: true })

      expect(await read(editPath)).toBe(onDisk)
      expect(await read(`${editPath}.saasfoundry.new`)).toBe(current)
      expect((await readManifest()).fileHashes[editPath]).toBe(hashFileContent(old))
    })
  })

  // FR-MAH-022 — `sf update` refreshes the tier agents of every declared host, Kimi Code included, with their baselines in the manifest
  it('writes the Kimi Code tier agents of a harness that declares kimi, and tracks their baselines', async () => {
    const hashes = await installTrackedHarness()
    await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code', 'kimi'] } }, workflow: { tool: 'none' }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    for (const tier of ['light', 'edit', 'build', 'fix', 'plan', 'terminal']) {
      const path = `.kimi-code/agents/sf-${tier}.md`
      const written = await readFile(join(projectDir, path), 'utf8')
      expect(written).toContain('name: sf-' + tier)
      expect(written).not.toMatch(/^model:/m)
      expect(manifest.fileHashes[path]).toBe(hashFileContent(written))
    }
    expect(existsSync(join(projectDir, '.codex/agents'))).toBe(false)
    expect(await readFile(join(projectDir, '.claude/agents/sf-fix.md'), 'utf8')).toContain('model: opus')
  })

  // #831 — the v1 harness deposited the stack's integration rules on every project
  it('migrates a v1 harness: removes the untouched integration rules, and the refresh does not bring them back', async () => {
    await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION, stackPresent: true })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    const hashes = await computeHarnessFileHashes(projectDir)
    expect(Object.keys(hashes).some((path) => path.startsWith('.claude/skills/sf-integration-rules/'))).toBe(true)
    await writeManifest({ modules: { harness: { version: 1, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    expect(manifest.modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
    expect(existsSync(join(projectDir, '.claude/skills/sf-integration-rules'))).toBe(false)
    expect(Object.keys(manifest.fileHashes).filter((path: string) => path.includes('sf-integration-rules'))).toEqual([])
    expect(existsSync(join(projectDir, '.claude/skills/sf-git-commit/SKILL.md'))).toBe(true)
  })

  it('preserves enabled agents and shared baselines without adopting customized shared files', async () => {
    const hashes = await installTrackedHarness()
    const sharedPath = '.agents/skills/sf-example/SKILL.md'
    await mkdir(join(projectDir, '.agents/skills/sf-example'), { recursive: true })
    await writeFile(join(projectDir, sharedPath), 'custom shared instructions\n')
    await writeFile(join(projectDir, 'AGENTS.md'), 'custom agent entry point\n')
    const baseline = hashFileContent('original shared instructions\n')
    const entryBaseline = hashFileContent('original entry point\n')
    const harness = { version: 1, managed: true, agents: ['claude-code', 'codex', 'kimi'] as ('claude-code' | 'codex' | 'kimi')[] }
    await writeManifest({ modules: { harness, advancedSkills: ['context7'] }, fileHashes: { ...hashes, [sharedPath]: baseline, 'AGENTS.md': entryBaseline } })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    expect(manifest.modules.harness).toEqual({ ...harness, version: harnessInstallerMeta.currentVersion })
    expect(manifest.modules.advancedSkills).toEqual(['context7'])
    expect(manifest.fileHashes[sharedPath]).toBe(baseline)
    expect(manifest.fileHashes['AGENTS.md']).toBe(entryBaseline)
    expect(await readFile(join(projectDir, sharedPath), 'utf8')).toBe('custom shared instructions\n')
    expect(await readFile(join(projectDir, 'AGENTS.md'), 'utf8')).toBe('custom agent entry point\n')
  })

  // The developer's answer is the team's default (#1026): a refresh rewrites the harness block, and
  // must neither drop it nor flip it (finding 12 of the adversarial review).
  it('keeps the recorded delegation consent and the routing overrides when it rewrites the harness block (#1026)', async () => {
    const hashes = await installTrackedHarness()
    const harness = {
      version: 1,
      managed: true,
      agents: ['claude-code', 'codex'] as ('claude-code' | 'codex')[],
      routing: { kinds: { prose: { tier: 'edit' } } },
      delegation: { ticketDelivery: 'declined' as const, decidedAt: '2026-10-19T10:00:00.000Z' }
    }
    await writeManifest({ modules: { harness }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })
    expect((await readManifest()).modules.harness).toEqual({ ...harness, version: harnessInstallerMeta.currentVersion })

    // A second run has nothing left to refresh and still leaves the answer alone.
    await updateCommand({ nonInteractive: true })
    expect((await readManifest()).modules.harness.delegation).toEqual(harness.delegation)
  })

  it('writes a sidecar for a user-edited deposit, never overwriting it', async () => {
    const hashes = await installTrackedHarness()

    // Baseline = an old template; disk = the user's own edit; target = current
    // template. All three differ → conflict → sidecar (save-new default).
    const editedPath = '.claude/skills/sf-git-commit/SKILL.md'
    hashes[editedPath] = hashFileContent('old template content\n')
    await writeFile(join(projectDir, editedPath), 'my precious user edit\n')
    await writeManifest({ modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    expect(await readFile(join(projectDir, editedPath), 'utf8')).toBe('my precious user edit\n')
    const sidecar = await readFile(join(projectDir, `${editedPath}.saasfoundry.new`), 'utf8')
    expect(sidecar).not.toBe('my precious user edit\n')
  })

  it('never touches nor tracks user-authored skills outside the sf- scope', async () => {
    const hashes = await installTrackedHarness()
    const userSkillPath = '.claude/skills/my-custom-skill/SKILL.md'
    await mkdir(join(projectDir, '.claude/skills/my-custom-skill'), { recursive: true })
    await writeFile(join(projectDir, userSkillPath), 'user skill\n')
    await writeManifest({ modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    expect(await readFile(join(projectDir, userSkillPath), 'utf8')).toBe('user skill\n')
    const manifest = await readManifest()
    expect(manifest.fileHashes[userSkillPath]).toBeUndefined()
  })

  it('adopts pre-tracking deposits on confirmation — every change lands as a sidecar', async () => {
    await installTrackedHarness()
    const stalePath = '.claude/skills/sf-git-commit/SKILL.md'
    await writeFile(join(projectDir, stalePath), 'pre-451 deposit content\n')
    // Pre-#451 install: no modules.harness, no fileHashes
    await writeManifest({})

    await updateCommand({})

    // Disk untouched, sidecar written, tracking adopted
    expect(await readFile(join(projectDir, stalePath), 'utf8')).toBe('pre-451 deposit content\n')
    expect(await readFile(join(projectDir, `${stalePath}.saasfoundry.new`), 'utf8')).toBeTruthy()
    const manifest = await readManifest()
    expect(manifest.modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
    expect(manifest.version).toBe(cliVersion)
  })

  it('skips adoption in non-interactive mode with a hint', async () => {
    await installTrackedHarness()
    await writeManifest({})

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    expect(manifest.modules?.harness).toBeUndefined()
    expect(manifest.version).toBe(FRESH_VERSION)
  })

  it('no-ops when the harness is already at the current CLI version', async () => {
    const hashes = await installTrackedHarness()
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const manifest = await readManifest()
    expect(manifest.version).toBe(cliVersion)
  })

  it.each([false, true])('repairs missing shared SRS skills without changing custom shared files (dryRun=%s)', async (dryRun) => {
    const agents = ['claude-code', 'codex'] as const
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: cliVersion, agents: [...agents] })
    await installSrsSkill({ targetPath: projectDir })
    const customizedPath = '.agents/skills/sf-git-commit/SKILL.md'
    await writeFile(join(projectDir, customizedPath), '# Custom shared commit instructions\n')
    await writeManifest({
      version: cliVersion,
      modules: { harness: { version: 1, agents: [...agents] } },
      tools: { srs: { enabled: true, backend: 'notion', rootPage: { id: 'srs-root', url: 'https://example.test/srs', name: 'acme-srs' } } },
      fileHashes: report?.fileHashes
    })
    const before = await readFile(manifestPath(), 'utf8')

    await updateCommand({ nonInteractive: true, dryRun })

    expect(await readFile(join(projectDir, customizedPath), 'utf8')).toBe('# Custom shared commit instructions\n')
    if (dryRun) {
      await expect(readFile('.agents/skills/sf-srs/SKILL.md', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    } else {
      expect(await readFile('.agents/skills/sf-srs/SKILL.md', 'utf8')).toContain('name: sf-srs')
      expect((await readManifest()).fileHashes['.agents/skills/sf-srs/SKILL.md']).toBeDefined()
    }
  })

  it('removes an obsolete SRS hook when a harness-only project has no SRS module', async () => {
    const hashes = await installTrackedHarness()
    const settingsPath = join(projectDir, '.claude', 'settings.json')
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'))
    settings.hooks.UserPromptSubmit = [
      {
        hooks: [
          { type: 'command', command: SRS_INTENT_HOOK_COMMAND },
          { type: 'command', command: 'echo user-hook' }
        ]
      }
    ]
    await writeFile(settingsPath, JSON.stringify(settings))
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    const updated = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(updated.hooks.UserPromptSubmit).toEqual([{ hooks: [{ type: 'command', command: 'echo user-hook' }] }])
    expect(updated.hooks.SessionStart).toEqual(settings.hooks.SessionStart)
  })

  it('does not change an obsolete SRS hook in dry-run mode', async () => {
    const hashes = await installTrackedHarness()
    const settingsPath = join(projectDir, '.claude', 'settings.json')
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'))
    settings.hooks.UserPromptSubmit = [{ hooks: [{ type: 'command', command: SRS_INTENT_HOOK_COMMAND }] }]
    const original = JSON.stringify(settings)
    await writeFile(settingsPath, original)
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true, dryRun: true })

    expect(await readFile(settingsPath, 'utf8')).toBe(original)
  })

  // Regression: the backfill first sat inside the refresh branch, so a project
  // already on the current CLI version — the overwhelmingly common case — never
  // reached it and was never offered the setting at all. It belongs with the
  // migration chains, which run on every invocation.
  it('materialises the language block even when the harness needs no refresh', async () => {
    const hashes = await installTrackedHarness()
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes })

    await updateCommand({ nonInteractive: true })

    expect((await readManifest()).language).toEqual({ srs: 'en', tickets: 'en', codeComments: 'en' })
  })

  it('fills only the missing surfaces, leaving an opt-out intact', async () => {
    const hashes = await installTrackedHarness()
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes, language: { tickets: 'fr' } })

    await updateCommand({ nonInteractive: true })

    expect((await readManifest()).language).toEqual({ srs: 'en', tickets: 'fr', codeComments: 'en' })
  })

  it('does not write the language block on a dry run', async () => {
    const hashes = await installTrackedHarness()
    await writeManifest({ version: cliVersion, modules: { harness: { version: 1 } }, fileHashes: hashes })

    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await updateCommand({ nonInteractive: true, dryRun: true })
    stdoutSpy.mockRestore()

    expect((await readManifest()).language).toBeUndefined()
  })

  it('dry-run reports the refresh without mutating anything', async () => {
    const hashes = await installTrackedHarness()
    const stalePath = '.claude/skills/sf-git-commit/SKILL.md'
    await writeFile(join(projectDir, stalePath), 'old template content\n')
    hashes[stalePath] = hashFileContent('old template content\n')
    await writeManifest({ modules: { harness: { version: 1 } }, fileHashes: hashes })

    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await updateCommand({ nonInteractive: true, dryRun: true })
    stdoutSpy.mockRestore()

    expect(await readFile(join(projectDir, stalePath), 'utf8')).toBe('old template content\n')
    const manifest = await readManifest()
    expect(manifest.version).toBe(FRESH_VERSION)
  })
  // #1384 — the dependency security scan reaches an installed harness through the v5 → v6 migration, then follows the CLI
  describe('the dependency security scan', () => {
    const SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
    const MODULE = 'scripts/saasfoundry/dependency-policy.cjs'
    const SCHEMA = 'scripts/saasfoundry/dependency-report.schema.json'
    const POLICY = 'security/dependencies.json'
    const WORKFLOW = '.github/workflows/dependency-security.yml'
    const output = () => logSpy.mock.calls.flat().join('\n')

    /** A harness installed by a CLI before the scan: tracked deposits, version 5. */
    const installV5 = async () => {
      const hashes = await installTrackedHarness()
      await writeManifest({ modules: { harness: { version: 5, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })
    }

    it('installs it in a project that has an npm lockfile, with its baselines, and the refresh then follows the CLI', async () => {
      await installV5()
      await writeFile(join(projectDir, 'package-lock.json'), JSON.stringify({ name: 'acme', lockfileVersion: 3, packages: { '': { name: 'acme' } } }))

      await updateCommand({ nonInteractive: true })

      const manifest = await readManifest()
      expect(manifest.modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
      for (const path of [SCRIPT, MODULE, SCHEMA, WORKFLOW, POLICY]) expect(existsSync(join(projectDir, path))).toBe(true)
      for (const path of [SCRIPT, MODULE, SCHEMA, WORKFLOW]) expect(manifest.fileHashes[path]).toBe(hashFileContent(await readFile(join(projectDir, path), 'utf8')))
      expect(await readFile(join(projectDir, WORKFLOW), 'utf8')).toContain('name: Dependency security')

      // An older script the project never edited is brought up to the CLI's by the next refresh, in place.
      await writeFile(join(projectDir, SCRIPT), 'older script\n')
      manifest.fileHashes[SCRIPT] = hashFileContent('older script\n')
      manifest.version = FRESH_VERSION
      await writeFile(manifestPath(), JSON.stringify(manifest, null, 2))
      await updateCommand({ nonInteractive: true })
      expect(await readFile(join(projectDir, SCRIPT), 'utf8')).toContain('Dependency security scan.')
      expect(existsSync(join(projectDir, `${SCRIPT}.saasfoundry.new`))).toBe(false)
    })

    // #1385 — a project that holds the scan from before its report has no schema to validate it: the refresh adds it, with no version bump
    it('adds the schema of the report to a project that holds the scan without it, with its baseline, on the next refresh', async () => {
      await installV5()
      await writeFile(join(projectDir, 'package-lock.json'), JSON.stringify({ name: 'acme', lockfileVersion: 3, packages: { '': { name: 'acme' } } }))
      await updateCommand({ nonInteractive: true })
      const manifest = await readManifest()
      const schema = await readFile(join(projectDir, SCHEMA), 'utf8')
      await rm(join(projectDir, SCHEMA))
      delete manifest.fileHashes[SCHEMA]
      manifest.version = FRESH_VERSION
      await writeFile(manifestPath(), JSON.stringify(manifest, null, 2))

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(projectDir, SCHEMA), 'utf8')).toBe(schema)
      expect((await readManifest()).fileHashes[SCHEMA]).toBe(hashFileContent(schema))
      expect(existsSync(join(projectDir, `${SCHEMA}.saasfoundry.new`))).toBe(false)
    })

    it('installs nothing in a project with no npm lockfile and no go.mod, and says why', async () => {
      await installV5()

      await updateCommand({ nonInteractive: true })

      for (const path of [SCRIPT, MODULE, SCHEMA, WORKFLOW, POLICY]) expect(existsSync(join(projectDir, path))).toBe(false)
      expect(output()).toContain('Dependency security scan not installed: the project has no package-lock.json and no go.mod')
      expect((await readManifest()).modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
    })

    it('never adds the scan to a project that went without it, nor a workflow it does not hold', async () => {
      await installV5()
      await writeFile(join(projectDir, 'package-lock.json'), JSON.stringify({ name: 'acme', lockfileVersion: 3, packages: { '': { name: 'acme' } } }))
      await updateCommand({ nonInteractive: true })
      await rm(join(projectDir, WORKFLOW))
      const manifest = await readManifest()
      manifest.version = FRESH_VERSION
      await writeFile(manifestPath(), JSON.stringify(manifest, null, 2))

      await updateCommand({ nonInteractive: true })

      expect(existsSync(join(projectDir, WORKFLOW))).toBe(false)
      expect(existsSync(join(projectDir, SCRIPT))).toBe(true)
    })

    it('lists what it would install on a dry run, and writes nothing', async () => {
      await installV5()
      await writeFile(join(projectDir, 'package-lock.json'), JSON.stringify({ name: 'acme', lockfileVersion: 3, packages: { '': { name: 'acme' } } }))
      const before = await readFile(manifestPath(), 'utf8')

      await updateCommand({ nonInteractive: true, dryRun: true })

      expect(existsSync(join(projectDir, SCRIPT))).toBe(false)
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('tells a project that had nothing to scan when the harness was installed, and has something since, that it carries no scan', async () => {
      await installV5()
      await updateCommand({ nonInteractive: true })
      expect(existsSync(join(projectDir, SCRIPT))).toBe(false)
      expect(output()).not.toContain('carries no dependency security scan')

      await writeFile(join(projectDir, 'package-lock.json'), JSON.stringify({ name: 'acme', lockfileVersion: 3, packages: { '': { name: 'acme' } } }))
      const before = await readFile(manifestPath(), 'utf8')
      await updateCommand({ nonInteractive: true })

      expect(output()).toContain('This project now has an npm lockfile to scan but carries no dependency security scan')
      expect(output()).toContain('guide/dependency-security')
      // it says the fact: it installs nothing, and tells no one to edit the manifest
      expect(output()).not.toContain('modules.harness.version')
      expect(existsSync(join(projectDir, SCRIPT))).toBe(false)
      expect((await readManifest()).modules.harness).toEqual(JSON.parse(before).modules.harness)
    })

    it('does not stop the refresh of the rest of the harness for a link at security/, when there is nothing to scan', async () => {
      const hashes = await installTrackedHarness()
      const stalePath = '.claude/skills/sf-git-commit/SKILL.md'
      await writeFile(join(projectDir, stalePath), 'old template content\n')
      hashes[stalePath] = hashFileContent('old template content\n')
      await mkdir(join(projectDir, 'elsewhere'))
      await symlink(join(projectDir, 'elsewhere'), join(projectDir, 'security'))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(projectDir, stalePath), 'utf8')).not.toBe('old template content\n')
      expect(process.exitCode).not.toBe(1)
    })
  })
})

// Regression for the examine Critical finding: after a conflicted refresh,
// the baseline must be the deposit TARGET — never the disk content —
// otherwise the next refresh classifies the user edit as 'update' and
// silently overwrites it in place.
describe('updateCommand — baseline integrity across refresh cycles', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-harness-cycle-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    process.chdir(projectDir)
    jest.clearAllMocks()
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(async () => {
    logSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
  })

  it('a user edit conflicted at cycle N is still intact after cycle N+1', async () => {
    await installHarness({ targetPath: projectDir, projectName: 'acme', version: FRESH_VERSION })
    const { computeHarnessFileHashes } = jest.requireActual<typeof import('../../../installers/harness.installer')>('../../../installers/harness.installer')
    const hashes = await computeHarnessFileHashes(projectDir)

    // Cycle N: baseline = old template, disk = user edit, target = current
    const editedPath = '.claude/skills/sf-git-commit/SKILL.md'
    hashes[editedPath] = hashFileContent('old template content\n')
    await writeFile(join(projectDir, editedPath), 'my precious user edit\n')
    await writeFile(
      join(projectDir, '.saasfoundry.json'),
      JSON.stringify(
        {
          $schema: manifestSchemaUrl,
          manifestVersion: 2,
          version: FRESH_VERSION,
          generatedAt: 'x',
          structure: 'cli',
          projectName: 'acme',
          mainBranch: 'main',
          modules: { harness: { version: 1 } },
          fileHashes: hashes
        },
        null,
        2
      )
    )
    await updateCommand({ nonInteractive: true })
    expect(await readFile(join(projectDir, editedPath), 'utf8')).toBe('my precious user edit\n')

    // Cycle N+1: force another version mismatch and re-run
    const afterCycle1 = JSON.parse(await readFile(join(projectDir, '.saasfoundry.json'), 'utf8'))
    afterCycle1.version = FRESH_VERSION
    await writeFile(join(projectDir, '.saasfoundry.json'), JSON.stringify(afterCycle1, null, 2))
    await updateCommand({ nonInteractive: true })

    // The edit must survive — the poisoned-baseline bug overwrote it here
    expect(await readFile(join(projectDir, editedPath), 'utf8')).toBe('my precious user edit\n')
  })
})
