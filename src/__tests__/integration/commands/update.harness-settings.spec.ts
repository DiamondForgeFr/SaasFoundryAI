import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import inquirer from 'inquirer'

import { SaaSFoundryManifest, manifestSchemaUrl } from '../../../types'
import { version as cliVersion } from '../../../../package.json'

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
import { GENERATED_REGION_START } from '../../../harness/agent-instructions'
import { CLAUDE_CAPTURE_COMMAND, CODEX_CAPTURE_COMMAND, CODEX_HOOKS_PATH, CODEX_RETRUST_NOTICE, V1_1_0_CAPTURE_COMMANDS } from '../../../harness/delegation-hooks'
import { CLAUDE_GUARD_COMMAND, CLAUDE_GUARD_HOOKS, CODEX_GUARD_COMMAND, CODEX_GUARD_TRUST_NOTICE, V1_2_0_GUARD_COMMANDS } from '../../../harness/guard-hook'
import { SESSION_START_COMMAND } from '../../../harness/session-start-hook'
import { computeHarnessFileHashes, harnessInstallerMeta, installHarness } from '../../../installers/harness.installer'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const FIXTURES = join(__dirname, '../../fixtures')
const sha = (content: Buffer | string): string => createHash('sha256').update(content).digest('hex')

type Settings = { hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]>; permissions?: { allow?: string[]; ask?: string[] }; [key: string]: unknown }

// #935 — `sf update` keeps `.claude/settings.json` current (the delegation capture hooks and the permission
// rules), and takes an installed harness from the released v3 to v5 in one run.
describe('updateCommand — .claude/settings.json and the harness v4 → v5 migration (#935)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  const SETTINGS = '.claude/settings.json'
  const path = (relative: string): string => join(projectDir, relative)
  const read = (relative: string): Promise<string> => readFile(path(relative), 'utf8')
  const readManifest = async (): Promise<SaaSFoundryManifest> => JSON.parse(await read('.saasfoundry.json'))
  const output = (): string => logSpy.mock.calls.flat().join('\n')
  const released = (version: string, name: string): Promise<string> => readFile(join(FIXTURES, 'released-bridges', version, name), 'utf8')

  const put = async (relative: string, content: string): Promise<void> => {
    await mkdir(dirname(path(relative)), { recursive: true })
    await writeFile(path(relative), content)
  }

  const writeManifest = async (overrides: Partial<SaaSFoundryManifest>): Promise<void> => {
    const manifest: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: 2,
      version: cliVersion,
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'acme',
      mainBranch: 'main',
      ...overrides
    }
    await writeFile(path('.saasfoundry.json'), JSON.stringify(manifest, null, 2))
  }

  /** A real harness install and its hash baseline, with the settings an older CLI left in place of today's. */
  const installHarnessWith = async (settings: string): Promise<Record<string, string>> => {
    await installHarness({ targetPath: projectDir, projectName: 'acme', version: cliVersion })
    await put(SETTINGS, settings)
    return computeHarnessFileHashes(projectDir)
  }

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-harness-settings-${Date.now()}-${Math.random().toString(36).slice(2)}`)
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

  describe('on every run, for a harness already at v5', () => {
    it('gives a project with an older allow list the new rules and the capture hooks, and keeps what the project added', async () => {
      const own = { model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }] } }
      const older = JSON.parse(await released('1.0.1', 'settings.json'))
      const hashes = await installHarnessWith(JSON.stringify({ ...older, ...own, hooks: { ...older.hooks, ...own.hooks } }, null, 2))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })
      expect(JSON.parse(await read(SETTINGS)).permissions.allow).not.toContain('Bash(sf agents route *)')

      await updateCommand({ nonInteractive: true })

      const settings = JSON.parse(await read(SETTINGS)) as Settings
      expect(settings.permissions?.allow).toEqual(expect.arrayContaining([...older.permissions.allow, 'Bash(sf agents route *)', 'Bash(sf agents delegation status)']))
      expect(settings.permissions?.ask).toEqual(expect.arrayContaining(['Bash(sf agents route --record*)']))
      expect(settings.hooks?.SubagentStop?.some((group) => group.hooks.some((hook) => hook.command === CLAUDE_CAPTURE_COMMAND))).toBe(true)
      expect(settings.hooks?.PostToolUse?.some((group) => group.hooks.some((hook) => hook.command === CLAUDE_CAPTURE_COMMAND))).toBe(true)
      expect(settings.hooks?.SessionStart?.flatMap((group) => group.hooks.map((hook) => hook.command))).toEqual([SESSION_START_COMMAND])
      expect(settings.model).toBe('opus')
      // #1106 — the guard hook is added next to the PreToolUse hook the project wrote
      expect(settings.hooks?.PreToolUse).toEqual([...own.hooks.PreToolUse, ...CLAUDE_GUARD_HOOKS.PreToolUse])
      expect(output()).toContain('.claude/settings.json: delegation capture and guard hooks and harness permissions merged in')
    })

    it('writes nothing the second time: same bytes, same modification time, nothing said', async () => {
      const hashes = await installHarnessWith(await released('1.0.1', 'settings.json'))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })
      await updateCommand({ nonInteractive: true })
      const once = await read(SETTINGS)
      const mtime = (await stat(path(SETTINGS))).mtimeMs
      logSpy.mockClear()

      await updateCommand({ nonInteractive: true })

      expect(await read(SETTINGS)).toBe(once)
      expect((await stat(path(SETTINGS))).mtimeMs).toBe(mtime)
      expect(output()).not.toContain('.claude/settings.json')
    })

    // #1251 — the shell shape check is on by absence: an update writes nothing to the manifest, and says what the guard does and how to change it
    describe('the shell shape check of the guard hook (#1251)', () => {
      const update = async (guard?: { shellShape: string }, agents?: string[]): Promise<void> => {
        const hashes = await installHarnessWith(await released('1.0.1', 'settings.json'))
        await writeManifest({
          modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, ...(agents ? { agents: agents as never } : {}), ...(guard ? { guard: guard as never } : {}) } },
          workflow: { tool: 'none' },
          fileHashes: hashes
        })
        await updateCommand({ nonInteractive: true })
      }

      it('says that the guard now refuses a line that is not one plain command, and how to switch it, and records nothing', async () => {
        await update()

        expect(output()).toContain('The guard hook now refuses a shell line that is not one plain command')
        expect(output()).toContain('sf agents shell-guard warn')
        expect(output()).toContain('sf agents shell-guard off')
        expect((await readManifest()).modules?.harness).not.toHaveProperty('guard')
      })

      it('says the mode a project recorded, and keeps it', async () => {
        await update({ shellShape: 'warn' })
        expect(output()).toContain('shell shape is warn')
        expect(output()).not.toContain('now refuses a shell line')
        expect((await readManifest()).modules?.harness?.guard).toEqual({ shellShape: 'warn' })
      })

      it('says nothing for a harness that declares neither Claude Code nor Codex, which have no guard hook', async () => {
        await update(undefined, ['gemini-cli'])
        expect(output()).not.toContain('shell shape')
        expect(output()).not.toContain('shell line')
      })
    })

    // Review of #935, row 1: the revoke list used to run on every update and silently removed a rule the project added on purpose
    it('never removes a rule on a plain update: a project that pre-approved the evidence commands on purpose keeps them, run after run', async () => {
      const mark = 'Bash(sf agents outcome mark *)'
      const record = 'Bash(sf agents outcome record *)'
      const hashes = await installHarnessWith(JSON.stringify({ permissions: { allow: ['Bash(make test)', mark, record] } }, null, 2))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })
      await updateCommand({ nonInteractive: true })

      const allow: string[] = JSON.parse(await read(SETTINGS)).permissions.allow
      expect(allow).toEqual(expect.arrayContaining(['Bash(make test)', mark, record, 'Bash(sf agents route *)']))
      expect(output()).toContain('your own keys, hooks and rules are kept.')
      expect(output()).not.toContain('removed the rule')
    })

    it('removes them once, at the v4 -> v5 migration, and names each one it removes', async () => {
      const mark = 'Bash(sf agents outcome mark *)'
      const record = 'Bash(sf agents outcome record *)'
      const hashes = await installHarnessWith(JSON.stringify({ permissions: { allow: ['Bash(make test)', mark, record] } }, null, 2))
      await writeManifest({ modules: { harness: { version: 4, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      const allow: string[] = JSON.parse(await read(SETTINGS)).permissions.allow
      expect(allow).toContain('Bash(make test)')
      expect(allow).not.toContain(mark)
      expect(allow).not.toContain(record)
      expect(output()).toContain(`.claude/settings.json: removed the rule ${mark}`)
      expect(output()).toContain(`.claude/settings.json: removed the rule ${record}`)
      expect((await readManifest()).modules?.harness?.version).toBe(harnessInstallerMeta.currentVersion)

      // A project that adds one back afterwards keeps it: no later update removes a rule
      const settings = JSON.parse(await read(SETTINGS))
      settings.permissions.allow.push(mark)
      await put(SETTINGS, JSON.stringify(settings))
      logSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(JSON.parse(await read(SETTINGS)).permissions.allow).toContain(mark)
      expect(output()).not.toContain('removed the rule')
    })

    // Review of #935, rows 2 and 3: these shapes were overwritten while the update said it had merged
    it.each([
      ['hooks is an array', { model: 'opus', hooks: [] }, '.claude/settings.json has `hooks` that is not an object: left as it is'],
      ['an event is a string', { hooks: { SubagentStop: 'nope' } }, '.claude/settings.json has `hooks.SubagentStop` that is not an array: left as it is'],
      ['allow is a string', { permissions: { allow: 'Bash(npm test)' } }, '.claude/settings.json has `permissions.allow` that is not an array: left as it is'],
      ['permissions is an array', { permissions: ['Bash(npm test)'] }, '.claude/settings.json has `permissions` that is not an object: left as it is']
    ])('leaves the file as it is and writes the proposal beside it when %s', async (_name, original, message) => {
      const text = JSON.stringify(original, null, 2)
      const hashes = await installHarnessWith(text)
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(await read(SETTINGS)).toBe(text)
      expect(JSON.parse(await read(`${SETTINGS}.saasfoundry.new`)).hooks.SubagentStop).toBeDefined()
      expect(output()).toContain(message)
      expect((await readManifest()).version).toBe(cliVersion)

      // Not "unchanged" the next time: the capture hooks are still missing, and the developer is told again
      logSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(output()).toContain(message)
      expect(await read(SETTINGS)).toBe(text)
    })

    it('says it once when the migration ran in this very update and could not merge: the every-update merge does not repeat it', async () => {
      const hashes = await installHarnessWith(JSON.stringify({ hooks: [] }))
      await writeManifest({ modules: { harness: { version: 4, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(output().split('has `hooks` that is not an object: left as it is')).toHaveLength(2)
      expect((await readManifest()).modules?.harness?.version).toBe(harnessInstallerMeta.currentVersion)
    })

    it('leaves a settings file that is not JSON as it is and writes the proposal beside it, without failing the update', async () => {
      const hashes = await installHarnessWith('{ "hooks": // mine\n')
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(await read(SETTINGS)).toBe('{ "hooks": // mine\n')
      expect(JSON.parse(await read(`${SETTINGS}.saasfoundry.new`)).hooks.SubagentStop).toBeDefined()
      expect(output()).toContain('.claude/settings.json is not valid JSON: left as it is')
      expect((await readManifest()).version).toBe(cliVersion)
    })

    it('leaves a symbolic link as it is, and writes the proposal beside it', async () => {
      const hashes = await installHarnessWith('{}')
      await rm(path(SETTINGS))
      await put('shared/settings.json', JSON.stringify({ model: 'opus' }))
      await symlink(path('shared/settings.json'), path(SETTINGS))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(await read('shared/settings.json')).toBe(JSON.stringify({ model: 'opus' }))
      expect(JSON.parse(await read(`${SETTINGS}.saasfoundry.new`)).model).toBe('opus')
      expect(output()).toContain('.claude/settings.json is a symbolic link: left as it is')
    })

    it('does not touch the settings of a harness that does not declare Claude Code', async () => {
      const older = await released('1.0.1', 'settings.json')
      const hashes = await installHarnessWith(older)
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['codex'] } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(await read(SETTINGS)).toBe(older)
    })

    // #1103 — the bare `sf status` that 1.0.1 wrote runs whatever `sf` comes first on the PATH
    it('replaces the bare sf status SessionStart command with the one that resolves the project CLI, keeping the project hook beside it', async () => {
      const older = JSON.parse(await released('1.0.1', 'settings.json'))
      const own = { hooks: [{ type: 'command', command: 'echo hello' }] }
      const hashes = await installHarnessWith(JSON.stringify({ ...older, hooks: { ...older.hooks, SessionStart: [own, ...older.hooks.SessionStart] } }, null, 2))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })
      const before = await read(SETTINGS)

      await updateCommand({ nonInteractive: true, dryRun: true })

      expect(await read(SETTINGS)).toBe(before)
      expect(JSON.parse(output().split('<sf-update-dry-run-report>')[1].split('</sf-update-dry-run-report>')[0]).harnessSettings).toEqual([{ path: SETTINGS, status: 'merged' }])

      await updateCommand({ nonInteractive: true })

      const commands = ((JSON.parse(await read(SETTINGS)) as Settings).hooks?.SessionStart ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))
      expect(commands).toEqual(['echo hello', SESSION_START_COMMAND])
      expect(commands).not.toContain('sf status --claude-friendly --no-network')
    })

    it('shows what it would merge in the dry-run report, and writes nothing', async () => {
      const older = await released('1.0.1', 'settings.json')
      const hashes = await installHarnessWith(older)
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true, dryRun: true })

      expect(await read(SETTINGS)).toBe(older)
      const report = JSON.parse(output().split('<sf-update-dry-run-report>')[1].split('</sf-update-dry-run-report>')[0])
      expect(report.harnessSettings).toEqual([{ path: SETTINGS, status: 'merged' }])
      expect(output()).toContain('would be merged in')
    })
  })

  // #1105 — v1.1.0, the current npm release, wrote a capture command that discarded the CLI stdout. The command that
  // replaces it lets the decision through, so the old text has to go: an update that left it beside the new one would
  // run two capture hooks, and the old, silent one would go on dropping every delegation that ended without its line.
  describe('a harness installed by v1.1.0 (#1105)', () => {
    let warnSpy: jest.SpyInstance
    const v110 = (name: string): Promise<string> => readFile(join(FIXTURES, 'harness', 'v1.1.0', name), 'utf8')
    const commands = (config: Settings, event: string): string[] => (config.hooks?.[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

    beforeEach(async () => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const hashes = await installHarnessWith(await v110('claude-settings.json'))
      await put(CODEX_HOOKS_PATH, await v110('codex-hooks.json'))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code', 'codex'] } }, workflow: { tool: 'none' }, fileHashes: hashes })
    })
    afterEach(() => warnSpy.mockRestore())

    it('has exactly one new capture hook per event after sf update, in the settings and in the Codex hooks file', async () => {
      await updateCommand({ nonInteractive: true })

      const settings = JSON.parse(await read(SETTINGS)) as Settings
      expect(commands(settings, 'SubagentStop')).toEqual([CLAUDE_CAPTURE_COMMAND])
      expect(commands(settings, 'PostToolUse')).toEqual([CLAUDE_CAPTURE_COMMAND])
      const codex = JSON.parse(await read(CODEX_HOOKS_PATH)) as Settings
      expect(commands(codex, 'SubagentStop')).toEqual([CODEX_CAPTURE_COMMAND])
      // nothing of v1.1.0 is left anywhere in either file
      for (const old of V1_1_0_CAPTURE_COMMANDS) {
        expect(await read(SETTINGS)).not.toContain(JSON.stringify(old).slice(1, -1))
        expect(await read(CODEX_HOOKS_PATH)).not.toContain(JSON.stringify(old).slice(1, -1))
      }
    })

    // #1106 — v1.1.0 had no PreToolUse hook: sf update adds the guard to both hosts, and keeps the hooks it had
    it('adds the PreToolUse guard hook of both hosts, keeps the other hooks, and tells the developer that Codex has to trust it', async () => {
      const before = JSON.parse(await read(SETTINGS)) as Settings
      const codexBefore = JSON.parse(await read(CODEX_HOOKS_PATH)) as Settings
      expect(before.hooks?.PreToolUse).toBeUndefined()
      expect(codexBefore.hooks?.PreToolUse).toBeUndefined()

      await updateCommand({ nonInteractive: true })

      const settings = JSON.parse(await read(SETTINGS)) as Settings
      expect(settings.hooks?.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
      expect(commands(settings, 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
      expect(commands(settings, 'SessionStart')).toEqual([SESSION_START_COMMAND])
      const codex = JSON.parse(await read(CODEX_HOOKS_PATH)) as Settings
      expect(commands(codex, 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
      expect(commands(codex, 'SubagentStop')).toEqual([CODEX_CAPTURE_COMMAND])
      expect(warnSpy.mock.calls.flat()).toContain(CODEX_GUARD_TRUST_NOTICE)

      warnSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(warnSpy.mock.calls.flat()).not.toContain(CODEX_GUARD_TRUST_NOTICE)
    })

    it('tells the developer that Codex has to trust the replaced hook, once', async () => {
      await updateCommand({ nonInteractive: true })
      expect(warnSpy.mock.calls.flat()).toContain(CODEX_RETRUST_NOTICE)

      warnSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(warnSpy.mock.calls.flat()).not.toContain(CODEX_RETRUST_NOTICE)
    })

    it('is byte-idempotent: a second sf update leaves both files as the first wrote them', async () => {
      await updateCommand({ nonInteractive: true })
      const once = [await read(SETTINGS), await read(CODEX_HOOKS_PATH)]
      const mtimes = [(await stat(path(SETTINGS))).mtimeMs, (await stat(path(CODEX_HOOKS_PATH))).mtimeMs]

      await updateCommand({ nonInteractive: true })

      expect([await read(SETTINGS), await read(CODEX_HOOKS_PATH)]).toEqual(once)
      expect([(await stat(path(SETTINGS))).mtimeMs, (await stat(path(CODEX_HOOKS_PATH))).mtimeMs]).toEqual(mtimes)
    })

    it('lists the replacement in the dry run and writes neither file', async () => {
      const before = [await read(SETTINGS), await read(CODEX_HOOKS_PATH)]

      await updateCommand({ nonInteractive: true, dryRun: true })

      expect([await read(SETTINGS), await read(CODEX_HOOKS_PATH)]).toEqual(before)
      const report = JSON.parse(output().split('<sf-update-dry-run-report>')[1].split('</sf-update-dry-run-report>')[0])
      expect(report.harnessSettings).toEqual([{ path: SETTINGS, status: 'merged' }])
    })
  })

  // #1251 — v1.2.0, the release before this one, wrote a guard line that lets through only the escape-hatch words. The line
  // that replaces it also lets through what a line that is not one plain command needs, so the old text has to go: an update
  // that left it beside the new one would run two guard hooks, and the old one would answer for every plain call.
  describe('a harness installed by v1.2.0 (#1251)', () => {
    let warnSpy: jest.SpyInstance
    const v120 = (name: string): Promise<string> => readFile(join(FIXTURES, 'harness', 'v1.2.0', name), 'utf8')
    const commands = (config: Settings, event: string): string[] => (config.hooks?.[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

    beforeEach(async () => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const hashes = await installHarnessWith(await v120('claude-settings.json'))
      await put(CODEX_HOOKS_PATH, await v120('codex-hooks.json'))
      await writeManifest({ modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents: ['claude-code', 'codex'] } }, workflow: { tool: 'none' }, fileHashes: hashes })
    })
    afterEach(() => warnSpy.mockRestore())

    it('replaces the guard hook of both hosts exactly once, and keeps every other hook', async () => {
      const before = JSON.parse(await read(SETTINGS)) as Settings
      expect(commands(before, 'PreToolUse')).toEqual([V1_2_0_GUARD_COMMANDS[0]])

      await updateCommand({ nonInteractive: true })

      const settings = JSON.parse(await read(SETTINGS)) as Settings
      expect(commands(settings, 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
      const codex = JSON.parse(await read(CODEX_HOOKS_PATH)) as Settings
      expect(commands(codex, 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
      for (const old of V1_2_0_GUARD_COMMANDS) {
        expect(await read(SETTINGS)).not.toContain(JSON.stringify(old).slice(1, -1))
        expect(await read(CODEX_HOOKS_PATH)).not.toContain(JSON.stringify(old).slice(1, -1))
      }
      expect(commands(settings, 'SubagentStop')).toEqual([CLAUDE_CAPTURE_COMMAND])
      expect(commands(codex, 'SubagentStop')).toEqual([CODEX_CAPTURE_COMMAND])
    })

    it('tells the developer that Codex has to trust the replaced hook, once, and is byte-idempotent', async () => {
      await updateCommand({ nonInteractive: true })
      expect(warnSpy.mock.calls.flat()).toContain(CODEX_GUARD_TRUST_NOTICE)
      const once = [await read(SETTINGS), await read(CODEX_HOOKS_PATH)]

      warnSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(warnSpy.mock.calls.flat()).not.toContain(CODEX_GUARD_TRUST_NOTICE)
      expect([await read(SETTINGS), await read(CODEX_HOOKS_PATH)]).toEqual(once)
    })
  })

  describe('a harness installed by 1.0.1 (v3)', () => {
    /** What 1.0.1 left: the pre-#937 CLAUDE.md, its AGENTS.md bridge, its settings, and no tier agent. */
    const installV101 = async (): Promise<void> => {
      const hashes = await installHarnessWith(await released('1.0.1', 'settings.json'))
      await put('CLAUDE.md', await readFile(join(FIXTURES, 'pre-937-claude-md', 'harness.CLAUDE.md'), 'utf8'))
      await put('AGENTS.md', await released('1.0.1', 'AGENTS.common.md'))
      await rm(path('.claude/agents'), { recursive: true, force: true })
      await rm(path('.claude/rules'), { recursive: true, force: true })
      await writeManifest({
        version: '1.0.1',
        modules: { harness: { version: 3, managed: true } },
        workflow: { tool: 'none' },
        fileHashes: { ...hashes, 'AGENTS.md': sha(await released('1.0.1', 'AGENTS.common.md')) }
      })
    }

    it('reaches v5 in one sf update: the instructions moved, the tier agents and the capture hooks in place', async () => {
      await installV101()

      await updateCommand({ nonInteractive: true })

      // v3 → v4: CLAUDE.md moved into AGENTS.md, no proposal left beside it
      expect(existsSync(path('CLAUDE.md'))).toBe(false)
      expect(await read('AGENTS.md')).toContain(GENERATED_REGION_START)
      expect(existsSync(path('AGENTS.md.saasfoundry.new'))).toBe(false)
      // the per-update refresh: the tier agents
      expect(existsSync(path('.claude/agents/sf-build.md'))).toBe(true)
      // v4 → v5: the capture hooks and the permissions, with the 1.0.1 rules kept
      const settings = JSON.parse(await read(SETTINGS)) as Settings
      expect(settings.hooks?.SubagentStop?.[0].matcher).toBe('sf-.*')
      expect(settings.permissions?.allow).toEqual(expect.arrayContaining(JSON.parse(await released('1.0.1', 'settings.json')).permissions.allow))
      expect(settings.permissions?.allow).toContain('Bash(sf agents route *)')
      // The consent is the developer's own answer: the update never records one
      const manifest = await readManifest()
      expect(manifest.modules?.harness?.version).toBe(harnessInstallerMeta.currentVersion)
      expect(manifest.modules?.harness?.delegation).toBeUndefined()
      expect(output()).toContain(
        "Migrated module 'harness' v3 → v7 via [003→004 move-claude-md-to-agents-md, 004→005 wire-delegation-capture, 005→006 add-dependency-security, 006→007 move-review-listener-to-pull-request]"
      )
    })

    it('is byte-idempotent: a second sf update writes nothing', async () => {
      await installV101()
      await updateCommand({ nonInteractive: true })
      const files = ['AGENTS.md', SETTINGS, '.saasfoundry.json', '.claude/agents/sf-build.md']
      const once = await Promise.all(files.map(read))
      const mtimes = await Promise.all(files.map(async (file) => (await stat(path(file))).mtimeMs))

      await updateCommand({ nonInteractive: true })

      expect(await Promise.all(files.map(read))).toEqual(once)
      expect(await Promise.all(files.map(async (file) => (await stat(path(file))).mtimeMs))).toEqual(mtimes)
    })

    it('lists the file the migration would merge in the dry run, once, and writes nothing', async () => {
      await installV101()

      await updateCommand({ nonInteractive: true, dryRun: true })

      const report = JSON.parse(output().split('<sf-update-dry-run-report>')[1].split('</sf-update-dry-run-report>')[0])
      const harness = report.moduleMigrations.find((pending: { module: string }) => pending.module === 'harness')
      const capture = harness.migrations.find((migration: { name: string }) => migration.name === 'wire-delegation-capture')
      expect(capture.preview).toEqual([{ action: 'merge', source: SETTINGS, reason: expect.stringContaining('delegation capture and guard hooks') }])
      // The migration lists it: the every-run merge does not list it a second time
      expect(report.harnessSettings).toBeUndefined()
      expect(await read(SETTINGS)).toBe(await released('1.0.1', 'settings.json'))
      expect(existsSync(path('CLAUDE.md'))).toBe(true)
    })

    it('removes the 1.0.1 CLAUDE.md bridge over an AGENTS.md project, and keeps the AGENTS.md as it is', async () => {
      const hashes = await installHarnessWith(await released('1.0.1', 'settings.json'))
      const own = '# acme\n\nUse pnpm.\n'
      await put('CLAUDE.md', await released('1.0.1', 'CLAUDE.bridge.md'))
      await put('AGENTS.md', own)
      await rm(path('.claude/agents'), { recursive: true, force: true })
      await writeManifest({ version: '1.0.1', modules: { harness: { version: 3, managed: true, agents: ['codex', 'claude-code'] } }, workflow: { tool: 'none' }, fileHashes: hashes })

      await updateCommand({ nonInteractive: true })

      expect(existsSync(path('CLAUDE.md'))).toBe(false)
      expect(existsSync(path('AGENTS.md.saasfoundry.new'))).toBe(false)
      expect(await read('AGENTS.md')).toContain(own.trimEnd())
      expect(output()).toContain('Removed CLAUDE.md: a generated bridge to AGENTS.md')
    })
  })
})
