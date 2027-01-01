import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { ADOPTION_COMMON_INSTRUCTIONS } from '../../../harness/agent-instructions'
import { CLAUDE_CAPTURE_COMMAND, CLAUDE_CAPTURE_HOOKS, V1_1_0_CAPTURE_COMMANDS } from '../../../harness/delegation-hooks'
import {
  HARNESS_ALLOWED_COMMANDS,
  HARNESS_ASK_COMMANDS,
  HARNESS_HOOKS,
  HARNESS_SUPERSEDED_COMMANDS,
  HARNESS_SUPERSEDED_HOOKS,
  claudeSettingsRoots,
  previewHarnessSettings,
  renderHarnessSettings,
  SCAFFOLD_SETTINGS_TEMPLATES,
  summarizeHarnessSettings,
  syncHarnessSettings,
  syncHarnessSettingsForProject,
  syncScaffoldSettingsTemplates
} from '../../../harness/harness-settings'
import { CLAUDE_GUARD_COMMAND, CLAUDE_GUARD_HOOKS } from '../../../harness/guard-hook'
import { SESSION_START_COMMAND, SESSION_START_HOOKS } from '../../../harness/session-start-hook'
import type { SaaSFoundryManifest } from '../../../types'
import { SRS_INTENT_HOOK_COMMAND } from '../../../utils/claude-settings'

const FIXTURES = join(__dirname, '../../fixtures/released-bridges')
const released = (version: string): Promise<string> => readFile(join(FIXTURES, version, 'settings.json'), 'utf8')
const ROOT = join(__dirname, '../../../..')

type Settings = { hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]>; permissions?: { allow?: string[]; ask?: string[] }; [key: string]: unknown }
const rendered = (existing?: string): { content: string; changed: boolean; removed: string[] } => {
  const result = renderHarnessSettings(existing)
  if ('error' in result) throw new Error(result.error)
  return result
}
const parsed = (existing?: string): Settings => JSON.parse(rendered(existing).content) as Settings

describe('renderHarnessSettings (#935)', () => {
  it('brings the settings of the 1.0.1 harness to the capture hooks and the delegation permissions, keeping what it had', async () => {
    const before = JSON.parse(await released('1.0.1')) as Settings
    const after = parsed(await released('1.0.1'))

    // The bare `sf status` command 1.0.1 wrote is replaced by the one that resolves the project's CLI (#1103).
    expect(before.hooks?.SessionStart?.map((group) => group.hooks[0].command)).toEqual(['sf status --claude-friendly --no-network'])
    expect(after.hooks?.SessionStart).toEqual(SESSION_START_HOOKS.SessionStart)
    expect(after.hooks?.SubagentStop).toEqual(CLAUDE_CAPTURE_HOOKS.SubagentStop)
    expect(after.hooks?.PostToolUse).toEqual(CLAUDE_CAPTURE_HOOKS.PostToolUse)
    // Everything 1.0.1 allowed is still allowed, in its order, and the delegation rules come after.
    expect(after.permissions?.allow?.slice(0, before.permissions!.allow!.length)).toEqual(before.permissions?.allow)
    expect(after.permissions?.allow).toEqual(expect.arrayContaining(['Bash(sf agents route *)', 'Bash(sf agents delegation status)', 'Bash(sf agents routing report)']))
    expect(after.permissions?.ask).toEqual([...HARNESS_ASK_COMMANDS])
    expect(before.permissions?.ask).toBeUndefined()
  })

  it('brings the settings of the 1.0.0 harness there too, keeping its SRS prompt hook', async () => {
    const after = parsed(await released('1.0.0'))

    expect(after.hooks?.UserPromptSubmit).toEqual(JSON.parse(await released('1.0.0')).hooks.UserPromptSubmit)
    expect(after.hooks?.SubagentStop).toBeDefined()
    expect(after.permissions?.allow).toEqual([...HARNESS_ALLOWED_COMMANDS])
  })

  it('writes the harness settings when there is no file', () => {
    const result = rendered(undefined)
    expect(result.changed).toBe(true)
    expect(JSON.parse(result.content)).toEqual({ hooks: HARNESS_HOOKS, permissions: { allow: [...HARNESS_ALLOWED_COMMANDS], ask: [...HARNESS_ASK_COMMANDS] } })
    expect(result.content.endsWith('\n')).toBe(true)
  })

  it('is idempotent: its own output has nothing left to add', () => {
    const first = rendered(undefined)
    const second = rendered(first.content)
    expect(second.changed).toBe(false)
    expect(second.content).toBe(first.content)
  })

  it('keeps the keys, the hooks and the rules the project wrote', () => {
    const own = {
      model: 'opus',
      env: { FOO: 'bar' },
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }],
        SubagentStop: [{ matcher: 'my-agent', hooks: [{ type: 'command', command: './mine.sh' }] }]
      },
      permissions: { allow: ['Bash(make test)'], deny: ['Bash(rm -rf *)'], ask: ['Bash(git push *)'] }
    }

    const after = parsed(JSON.stringify(own))

    expect(after.model).toBe('opus')
    expect(after.env).toEqual({ FOO: 'bar' })
    // The guard hook (#1106) joins the project's own PreToolUse hook; it does not replace it
    expect(after.hooks?.PreToolUse).toEqual([...own.hooks.PreToolUse, ...CLAUDE_GUARD_HOOKS.PreToolUse])
    expect(after.hooks?.SessionStart?.[0]).toEqual(own.hooks.SessionStart[0])
    expect(after.hooks?.SessionStart?.map((group) => group.hooks[0].command)).toContain(SESSION_START_COMMAND)
    expect(after.hooks?.SubagentStop?.[0]).toEqual(own.hooks.SubagentStop[0])
    expect(after.hooks?.SubagentStop?.some((group) => group.hooks.some((hook) => hook.command === CLAUDE_CAPTURE_COMMAND))).toBe(true)
    expect(after.permissions).toMatchObject({ deny: ['Bash(rm -rf *)'] })
    expect(after.permissions?.allow?.[0]).toBe('Bash(make test)')
    expect(after.permissions?.ask?.slice(0, 1)).toEqual(['Bash(git push *)'])
  })

  // #1106 — a PreToolUse hook refuses an agent's own bypass of a guard, in every project the harness manages
  describe('the PreToolUse guard hook (#1106)', () => {
    const preToolUse = (settings: Settings) => (settings.hooks?.PreToolUse ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

    it('is part of the harness settings written when there is no file', () => {
      expect(parsed(undefined).hooks?.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
      expect(preToolUse(parsed(undefined))).toEqual([CLAUDE_GUARD_COMMAND])
    })

    it('is added to a project that has none, next to the PreToolUse hooks it wrote, and only once', () => {
      const own = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh' }] }] } }

      const first = rendered(JSON.stringify(own))
      const after = JSON.parse(first.content) as Settings

      expect(first.changed).toBe(true)
      expect(preToolUse(after)).toEqual(['./check.sh', CLAUDE_GUARD_COMMAND])
      const second = rendered(first.content)
      expect(second.changed).toBe(false)
      expect(second.content).toBe(first.content)
    })

    it('is added to a project updated from the 1.0.1 and the 1.0.0 harness', async () => {
      for (const version of ['1.0.1', '1.0.0']) expect(preToolUse(parsed(await released(version)))).toEqual([CLAUDE_GUARD_COMMAND])
    })
  })

  it('replaces the bare-sf capture command the first build wrote, and nothing else', () => {
    const legacy = { hooks: { SubagentStop: [{ matcher: 'sf-.*', hooks: [{ type: 'command', command: 'sf agents outcome capture --host claude-code' }] }] } }

    const after = parsed(JSON.stringify(legacy))

    const commands = (after.hooks?.SubagentStop ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))
    expect(commands).toEqual([CLAUDE_CAPTURE_COMMAND])
  })

  // #1105 — v1.1.0, the current npm release, wrote a capture command that discarded the CLI stdout. The new one lets it
  // through, so the old text is superseded: left beside the new hook it would stay and go on dropping every decision.
  describe('a project updated from v1.1.0 (#1105)', () => {
    const v110 = (): Promise<string> => readFile(join(__dirname, '../../fixtures/harness/v1.1.0/claude-settings.json'), 'utf8')
    const eventCommands = (settings: Settings, event: string) => (settings.hooks?.[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

    it('ends with one capture hook per event, the new one, and keeps the hooks and rules it had', async () => {
      const before = JSON.parse(await v110()) as Settings
      const result = rendered(await v110())
      const after = JSON.parse(result.content) as Settings

      expect(result.changed).toBe(true)
      expect(eventCommands(after, 'SubagentStop')).toEqual([CLAUDE_CAPTURE_COMMAND])
      expect(eventCommands(after, 'PostToolUse')).toEqual([CLAUDE_CAPTURE_COMMAND])
      expect(after.hooks?.SubagentStop).toEqual(CLAUDE_CAPTURE_HOOKS.SubagentStop)
      expect(eventCommands(after, 'SessionStart')).toEqual([SESSION_START_COMMAND])
      // #1106 — the guard hook v1.1.0 did not have is added
      expect(after.hooks?.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
      expect(after.hooks?.UserPromptSubmit).toEqual(before.hooks?.UserPromptSubmit)
      expect(after.permissions?.allow?.slice(0, before.permissions!.allow!.length)).toEqual(before.permissions?.allow)
      expect(after.permissions?.ask).toEqual([...HARNESS_ASK_COMMANDS])
    })

    it('is idempotent: a second run has nothing to change and writes the same text', async () => {
      const once = rendered(await v110())
      const twice = rendered(once.content)
      expect(twice.changed).toBe(false)
      expect(twice.content).toBe(once.content)
    })

    it('supersedes the v1.1.0 commands of both hosts, and only those', () => {
      for (const command of V1_1_0_CAPTURE_COMMANDS) expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(CLAUDE_CAPTURE_COMMAND)).toBe(false)
      expect(HARNESS_SUPERSEDED_COMMANDS).toHaveLength(3)
    })

    it('leaves a hand-edited copy of the old command alone: it is the project own, and the new hook comes beside it', () => {
      const mine = `${V1_1_0_CAPTURE_COMMANDS[0]} # mine`
      const after = parsed(JSON.stringify({ hooks: { SubagentStop: [{ matcher: 'sf-.*', hooks: [{ type: 'command', command: mine }] }] } }))
      expect(eventCommands(after, 'SubagentStop')).toEqual([mine, CLAUDE_CAPTURE_COMMAND])
    })
  })

  // #1103 — the settings merge only adds a command whose exact string is missing, so a changed hook command has to
  // supersede the one it replaces, or the project would run both.
  describe('the session-start hook (#1103)', () => {
    const sessionStart = (settings: Settings) => (settings.hooks?.SessionStart ?? []).flatMap((group) => group.hooks.map((hook) => hook.command))

    it('is the command that resolves the project CLI, with a timeout, and no bare sf', () => {
      expect(HARNESS_HOOKS.SessionStart).toEqual([{ hooks: [{ type: 'command', command: SESSION_START_COMMAND, timeout: 30 }] }])
      expect(SESSION_START_COMMAND).toContain('node_modules/.bin/saasfoundryai')
      expect(SESSION_START_COMMAND).toContain('status --agent-friendly --no-network')
      expect(SESSION_START_COMMAND).not.toContain('sf status')
    })

    it.each(['sf status --claude-friendly --no-network', 'sf status --agent-friendly --no-network'])('replaces the bare `%s` and keeps the hooks around it', (bare) => {
      const own = {
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }, { hooks: [{ type: 'command', command: bare }] }, { hooks: [{ type: 'command', command: 'echo after' }] }] }
      }

      const after = parsed(JSON.stringify(own))

      // The replacement takes the place of the command it supersedes (#1486).
      expect(sessionStart(after)).toEqual(['echo hello', SESSION_START_COMMAND, 'echo after'])
    })

    it('renders the settings of the 1.0.0 and 1.0.1 harness once, with no duplicate on a second pass', async () => {
      for (const version of ['1.0.0', '1.0.1']) {
        const first = rendered(await released(version))
        expect(sessionStart(JSON.parse(first.content) as Settings)).toEqual([SESSION_START_COMMAND])
        const second = rendered(first.content)
        expect(second.changed).toBe(false)
        expect(second.content).toBe(first.content)
      }
    })

    it('leaves a session-start command the project wrote itself', () => {
      const own = {
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: 'command', command: 'sf status --agent-friendly' },
                { type: 'command', command: 'saasfoundryai status --json' }
              ]
            }
          ]
        }
      }
      expect(sessionStart(parsed(JSON.stringify(own)))).toEqual(['sf status --agent-friendly', 'saasfoundryai status --json', SESSION_START_COMMAND])
    })

    it('shares one superseded list with the capture hook, so a later release appends to it', () => {
      // capture, session start, and the guard since #1228
      expect(HARNESS_SUPERSEDED_COMMANDS).toHaveLength(3)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes('sf status --claude-friendly --no-network')).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes('sf agents outcome capture --host codex')).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(SESSION_START_COMMAND)).toBe(false)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(CLAUDE_CAPTURE_COMMAND)).toBe(false)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes('echo hello')).toBe(false)
    })
  })

  it('says why text that is not a JSON object cannot be merged, and never throws', () => {
    expect(renderHarnessSettings('{ "hooks": ')).toEqual({ error: 'is not valid JSON' })
    expect(renderHarnessSettings('[]')).toEqual({ error: 'is not a JSON object' })
    expect(renderHarnessSettings('null')).toEqual({ error: 'is not a JSON object' })
  })

  // Review of #935, row 3: `"hooks": []` took the event keys on an array, JSON.stringify dropped them and the
  // status said merged while the capture hooks were missing, then `unchanged` on every later run.
  it.each([
    ['hooks is an array', '{ "hooks": [] }', 'has `hooks` that is not an object'],
    ['hooks is a string', '{ "hooks": "none" }', 'has `hooks` that is not an object'],
    ['hooks is null', '{ "hooks": null }', 'has `hooks` that is not an object'],
    ['an event is an object', '{ "hooks": { "SubagentStop": { "hooks": [] } } }', 'has `hooks.SubagentStop` that is not an array'],
    ['an event is a string', '{ "hooks": { "PostToolUse": "nope" } }', 'has `hooks.PostToolUse` that is not an array'],
    ['a group has no hooks array', '{ "hooks": { "SessionStart": [{ "matcher": "x" }] } }', 'has an entry of `hooks.SessionStart` that is not a hook group'],
    ['a group is a string', '{ "hooks": { "SessionStart": ["echo hello"] } }', 'has an entry of `hooks.SessionStart` that is not a hook group'],
    ['a hook is a string', '{ "hooks": { "SubagentStop": [{ "hooks": ["echo"] }] } }', 'has an entry of `hooks.SubagentStop` that is not a hook group']
  ])('does not merge into hooks that are not hook groups (%s)', (_name, text, reason) => {
    expect(renderHarnessSettings(text)).toEqual({ error: reason })
  })

  // Review of #935, row 2: a string `allow` was lost, an array `permissions` was spread into "0", "1" keys, and the
  // status said merged.
  it.each([
    ['permissions is an array', '{ "permissions": ["Bash(npm test)"] }', 'has `permissions` that is not an object'],
    ['permissions is a string', '{ "permissions": "all" }', 'has `permissions` that is not an object'],
    ['permissions is null', '{ "permissions": null }', 'has `permissions` that is not an object'],
    ['allow is a string', '{ "permissions": { "allow": "Bash(npm test)" } }', 'has `permissions.allow` that is not an array'],
    ['allow is an object', '{ "permissions": { "allow": { "0": "Bash(npm test)" } } }', 'has `permissions.allow` that is not an array'],
    ['ask is a string', '{ "permissions": { "ask": "Bash(git push *)" } }', 'has `permissions.ask` that is not an array']
  ])('does not merge into permissions of another shape (%s)', (_name, text, reason) => {
    expect(renderHarnessSettings(text)).toEqual({ error: reason })
  })

  it('still merges when the shapes it would add to are absent or right: other keys may be of any shape', () => {
    const after = parsed(JSON.stringify({ env: ['not', 'an', 'object'], permissions: { deny: 'whatever', additionalDirectories: { a: 1 } }, hooks: { Notification: 'not mine to judge' } }))
    expect(after.env).toEqual(['not', 'an', 'object'])
    expect(after.hooks?.Notification).toBe('not mine to judge')
    expect(after.hooks?.SubagentStop).toBeDefined()
    expect(after.permissions).toMatchObject({ deny: 'whatever', additionalDirectories: { a: 1 } })
  })

  // Review of #935, row 1: the pre-release rules are revoked by the one-shot steps only, never by the merge
  // `sf update` runs on every run, and a step that does remove one names it.
  describe('the pre-release rules (revoke)', () => {
    const own = JSON.stringify({ permissions: { allow: ['Bash(npm test)', 'Bash(sf agents outcome mark *)', 'Bash(sf agents outcome record *)'] } })

    it('keeps a rule the project added on purpose when the merge does not revoke, which is the default', () => {
      const result = rendered(own)
      expect(result.removed).toEqual([])
      expect((JSON.parse(result.content) as Settings).permissions?.allow).toEqual(expect.arrayContaining(['Bash(npm test)', 'Bash(sf agents outcome mark *)', 'Bash(sf agents outcome record *)']))
    })

    it('removes them, and names each one, when asked to revoke', () => {
      const result = renderHarnessSettings(own, { revoke: true })
      if ('error' in result) throw new Error(result.error)
      expect(result.removed).toEqual(['Bash(sf agents outcome mark *)', 'Bash(sf agents outcome record *)'])
      const allow = (JSON.parse(result.content) as Settings).permissions?.allow
      expect(allow).toContain('Bash(npm test)')
      expect(allow).not.toContain('Bash(sf agents outcome mark *)')
      expect(allow).not.toContain('Bash(sf agents outcome record *)')
    })

    it('counts the removal as a change even when nothing else is missing', () => {
      const complete = JSON.parse(rendered(undefined).content) as Settings
      complete.permissions!.allow!.push('Bash(sf agents outcome mark *)')
      expect(renderHarnessSettings(JSON.stringify(complete), { revoke: true })).toMatchObject({ changed: true, removed: ['Bash(sf agents outcome mark *)'] })
      expect(renderHarnessSettings(JSON.stringify(complete))).toMatchObject({ changed: false, removed: [] })
    })

    it('names nothing when the file carries none of them', () => {
      expect(renderHarnessSettings(JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }), { revoke: true })).toMatchObject({ removed: [] })
    })
  })

  it('treats an empty file as no file', () => {
    expect(rendered('').changed).toBe(true)
    expect(rendered('  \n').content).toBe(rendered(undefined).content)
  })

  // The scaffold templates (#935): the three `settings.json` a generated project starts from carry the same hooks
  // and rules as an installed one. Compared as JSON: Prettier lays the arrays out its own way.
  it.each(['scaffolds/overlays/monorepo/root/.claude/settings.json', 'scaffolds/blueprints/api/.claude/settings.json', 'scaffolds/blueprints/web/.claude/settings.json'])(
    'is what the scaffold template %s holds',
    async (template) => {
      const content = await readFile(join(ROOT, template), 'utf8')
      expect(JSON.parse(content)).toEqual(JSON.parse(rendered(undefined).content))
      // A project that starts from the template needs nothing from the first update.
      expect(rendered(content).changed).toBe(false)
    }
  )
})

describe('syncHarnessSettings (#935)', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-harness-settings-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const put = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const read = (path: string): Promise<string> => readFile(join(dir, path), 'utf8')
  const SETTINGS = '.claude/settings.json'
  const SIDECAR = '.claude/settings.json.saasfoundry.new'

  it('creates the file, and its directory, in a project that has none', async () => {
    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'created' })
    expect(JSON.parse(await read(SETTINGS))).toEqual(JSON.parse(rendered(undefined).content))
  })

  it('merges into a project’s file and keeps everything it had', async () => {
    await put(SETTINGS, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(make test)'] } }, null, 2))

    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'merged' })
    const settings = JSON.parse(await read(SETTINGS)) as Settings
    expect(settings.model).toBe('opus')
    expect(settings.permissions?.allow?.[0]).toBe('Bash(make test)')
    expect(settings.hooks?.SubagentStop).toBeDefined()
  })

  it('does not rewrite a file with nothing to add: bytes and modification time stay', async () => {
    await put(SETTINGS, rendered(undefined).content.replace(/\n$/, '').replaceAll('  ', '    '))
    const before = await stat(join(dir, SETTINGS))
    const bytes = await read(SETTINGS)

    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'unchanged' })
    expect(await read(SETTINGS)).toBe(bytes)
    expect((await stat(join(dir, SETTINGS))).mtimeMs).toBe(before.mtimeMs)
  })

  // #1382: a local CI run dropped the SRS hook from this repository's settings, and `sf status` then asked for
  // `sf agents refresh --scope shared` to bring a guard hook back. That refresh (revoke on) adds the missing guard
  // and keeps the SRS prompt hook of a project that has the SRS module.
  it('brings a missing guard hook back and keeps the SRS prompt hook of a project with the SRS module (#1382)', async () => {
    const own = JSON.parse(await readFile(join(ROOT, SETTINGS), 'utf8')) as Settings
    const withoutGuard: Settings = { ...own, hooks: Object.fromEntries(Object.entries(own.hooks ?? {}).filter(([event]) => event !== 'PreToolUse')) }
    expect(withoutGuard.hooks?.UserPromptSubmit?.flatMap((group) => group.hooks.map((hook) => hook.command))).toEqual([SRS_INTENT_HOOK_COMMAND])
    await put(SETTINGS, JSON.stringify(withoutGuard, null, 2))

    const result = await syncHarnessSettings(dir, '.', { revoke: true })

    expect(result).toEqual({ path: SETTINGS, status: 'merged' })
    const after = JSON.parse(await read(SETTINGS)) as Settings
    expect(after.hooks?.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
    expect(after.hooks?.UserPromptSubmit).toEqual(own.hooks?.UserPromptSubmit)
    expect(after.permissions).toEqual(own.permissions)
  })

  it('writes nothing the second time', async () => {
    await put(SETTINGS, await released('1.0.1'))
    expect((await syncHarnessSettings(dir)).status).toBe('merged')
    const once = await read(SETTINGS)
    const mtime = (await stat(join(dir, SETTINGS))).mtimeMs

    expect((await syncHarnessSettings(dir)).status).toBe('unchanged')

    expect(await read(SETTINGS)).toBe(once)
    expect((await stat(join(dir, SETTINGS))).mtimeMs).toBe(mtime)
  })

  it('leaves text that is not JSON as it is and proposes the harness settings beside it', async () => {
    const broken = '{ "hooks": // my notes\n'
    await put(SETTINGS, broken)

    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'sidecar', sidecar: SIDECAR, reason: 'is not valid JSON' })
    expect(await read(SETTINGS)).toBe(broken)
    expect(JSON.parse(await read(SIDECAR))).toEqual(JSON.parse(rendered(undefined).content))
  })

  it('leaves a symbolic link as it is, proposes the merged settings of what it leads to, and writes through nothing', async () => {
    await put('shared/settings.json', JSON.stringify({ model: 'opus' }))
    await mkdir(join(dir, '.claude'), { recursive: true })
    await symlink(join(dir, 'shared/settings.json'), join(dir, SETTINGS))

    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'sidecar', sidecar: SIDECAR, reason: 'is a symbolic link' })
    expect(await read('shared/settings.json')).toBe(JSON.stringify({ model: 'opus' }))
    expect(JSON.parse(await read(SIDECAR)).model).toBe('opus')
    expect(JSON.parse(await read(SIDECAR)).hooks.SubagentStop).toBeDefined()
  })

  it('has nothing to propose for a link whose target already carries everything', async () => {
    await put('shared/settings.json', rendered(undefined).content)
    await mkdir(join(dir, '.claude'), { recursive: true })
    await symlink(join(dir, 'shared/settings.json'), join(dir, SETTINGS))

    expect(await syncHarnessSettings(dir)).toEqual({ path: SETTINGS, status: 'unchanged' })
    await expect(stat(join(dir, SIDECAR))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('leaves a hard-linked file as it is, since a write would change its other name', async () => {
    await put('shared/settings.json', JSON.stringify({ model: 'opus' }))
    await mkdir(join(dir, '.claude'), { recursive: true })
    await link(join(dir, 'shared/settings.json'), join(dir, SETTINGS))

    const result = await syncHarnessSettings(dir)

    expect(result).toMatchObject({ status: 'sidecar', reason: 'is a hard-linked file' })
    expect(await read('shared/settings.json')).toBe(JSON.stringify({ model: 'opus' }))
  })

  it('skips a linked .claude directory: nothing is written through it', async () => {
    await mkdir(join(dir, 'elsewhere'), { recursive: true })
    await symlink(join(dir, 'elsewhere'), join(dir, '.claude'))

    const result = await syncHarnessSettings(dir)

    expect(result).toMatchObject({ path: SETTINGS, status: 'skipped' })
    await expect(stat(join(dir, 'elsewhere/settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('skips a directory that stands where the file should be', async () => {
    await mkdir(join(dir, SETTINGS), { recursive: true })
    expect(await syncHarnessSettings(dir)).toEqual({ path: SETTINGS, status: 'skipped', reason: 'is not a regular file' })
  })

  it('refuses to write the proposal through a link', async () => {
    await put(SETTINGS, '{')
    await put('elsewhere.txt', 'precious')
    await symlink(join(dir, 'elsewhere.txt'), join(dir, SIDECAR))

    const result = await syncHarnessSettings(dir)

    expect(result.status).toBe('skipped')
    expect(await read('elsewhere.txt')).toBe('precious')
  })

  it('writes nothing in a dry run and says what it would do', async () => {
    await put('b/.claude/settings.json', '{')
    await put('a/.claude/settings.json', await released('1.0.1'))

    expect(await syncHarnessSettings(dir, 'a', { dryRun: true })).toEqual({ path: `a/${SETTINGS}`, status: 'merged' })
    expect(await syncHarnessSettings(dir, 'b', { dryRun: true })).toMatchObject({ status: 'sidecar', sidecar: `b/${SIDECAR}` })
    expect(await syncHarnessSettings(dir, 'c', { dryRun: true })).toEqual({ path: `c/${SETTINGS}`, status: 'created' })

    expect(await read(`a/${SETTINGS}`)).toBe(await released('1.0.1'))
    await expect(stat(join(dir, `b/${SIDECAR}`))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(dir, 'c'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('names the paths relative to the project for a root other than the project root', async () => {
    const result = await syncHarnessSettings(dir, 'apps/acme-api')
    expect(result.path).toBe('apps/acme-api/.claude/settings.json')
    expect(JSON.parse(await read(result.path))).toBeDefined()
  })

  it('summarises what changed and what needs the developer, and says nothing of a file already current', () => {
    const lines = summarizeHarnessSettings([
      { path: SETTINGS, status: 'merged' },
      { path: 'apps/a/.claude/settings.json', status: 'unchanged' },
      { path: 'apps/b/.claude/settings.json', status: 'sidecar', sidecar: 'apps/b/.claude/settings.json.saasfoundry.new', reason: 'is not valid JSON' }
    ])

    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ needsAttention: false, text: expect.stringContaining('merged in') })
    expect(lines[1]).toMatchObject({ needsAttention: true, text: expect.stringContaining('apps/b/.claude/settings.json.saasfoundry.new') })
    expect(summarizeHarnessSettings([{ path: SETTINGS, status: 'merged' }], { dryRun: true })[0].text).toContain('would be merged in')
  })

  // Review of #935, row 2 and 3: a shape the merge would have to overwrite is a sidecar, never a "merged" that lost something
  it.each([
    ['hooks is an array', '{ "model": "opus", "hooks": [] }', 'has `hooks` that is not an object'],
    ['an event is not an array', '{ "hooks": { "SubagentStop": "nope" } }', 'has `hooks.SubagentStop` that is not an array'],
    ['permissions is an array', '{ "permissions": ["Bash(npm test)"] }', 'has `permissions` that is not an object'],
    ['allow is a string', '{ "permissions": { "allow": "Bash(npm test)" } }', 'has `permissions.allow` that is not an array']
  ])('leaves the file as it is and proposes a sidecar when %s', async (_name, text, reason) => {
    await put(SETTINGS, text)
    const before = await stat(join(dir, SETTINGS))

    const result = await syncHarnessSettings(dir)

    expect(result).toEqual({ path: SETTINGS, status: 'sidecar', sidecar: SIDECAR, reason })
    expect(await read(SETTINGS)).toBe(text)
    expect((await stat(join(dir, SETTINGS))).mtimeMs).toBe(before.mtimeMs)
    expect(JSON.parse(await read(SIDECAR)).hooks.SubagentStop).toBeDefined()
    // The next run says the same: it is not "unchanged" while the capture hooks are missing
    expect((await syncHarnessSettings(dir)).status).toBe('sidecar')
  })

  // Review of #935, row 1
  describe('revoking the pre-release rules', () => {
    const MARK = 'Bash(sf agents outcome mark *)'
    const RECORD = 'Bash(sf agents outcome record *)'
    const own = (): string => JSON.stringify({ permissions: { allow: ['Bash(npm test)', MARK, RECORD] } }, null, 2)

    it('never removes a rule on its own: the merge sf update runs on every run only adds', async () => {
      await put(SETTINGS, own())

      const result = await syncHarnessSettings(dir)

      expect(result).toEqual({ path: SETTINGS, status: 'merged' })
      expect(JSON.parse(await read(SETTINGS)).permissions.allow).toEqual(expect.arrayContaining(['Bash(npm test)', MARK, RECORD]))
      expect(summarizeHarnessSettings([result]).map((line) => line.text)).toEqual([expect.stringContaining('your own keys, hooks and rules are kept.')])
      // Run after run, it stays that way
      expect((await syncHarnessSettings(dir)).status).toBe('unchanged')
      expect(JSON.parse(await read(SETTINGS)).permissions.allow).toEqual(expect.arrayContaining([MARK, RECORD]))
    })

    it('removes them and names each one when asked to revoke', async () => {
      await put(SETTINGS, own())

      const result = await syncHarnessSettings(dir, '.', { revoke: true })

      expect(result).toEqual({ path: SETTINGS, status: 'merged', removed: [MARK, RECORD] })
      const allow: string[] = JSON.parse(await read(SETTINGS)).permissions.allow
      expect(allow).toContain('Bash(npm test)')
      expect(allow).not.toContain(MARK)
      expect(allow).not.toContain(RECORD)
      const lines = summarizeHarnessSettings([result])
      expect(lines.map((line) => line.text)).toEqual([
        expect.stringContaining('your own keys, hooks and rules are kept, except the rule named below'),
        expect.stringContaining(`removed the rule ${MARK}`),
        expect.stringContaining(`removed the rule ${RECORD}`)
      ])
      expect(lines.slice(1).every((line) => line.needsAttention)).toBe(true)
    })

    it('says what it would remove in a dry run, and removes nothing', async () => {
      await put(SETTINGS, own())

      const result = await syncHarnessSettings(dir, '.', { revoke: true, dryRun: true })

      expect(result).toEqual({ path: SETTINGS, status: 'merged', removed: [MARK, RECORD] })
      expect(await read(SETTINGS)).toBe(own())
      expect(summarizeHarnessSettings([result], { dryRun: true }).map((line) => line.text)).toEqual(expect.arrayContaining([expect.stringContaining(`would remove the rule ${RECORD}`)]))
    })

    it('lists the rules it would remove in the preview of a migration', () => {
      const [entry] = previewHarnessSettings([{ path: SETTINGS, status: 'merged', removed: [MARK] }])
      expect(entry).toMatchObject({ action: 'merge', source: SETTINGS, reason: expect.stringContaining(`this rule, which is removed: ${MARK}`) })
      expect(previewHarnessSettings([{ path: SETTINGS, status: 'merged' }])[0].reason).not.toContain('removed')
    })
  })
})

describe('claudeSettingsRoots (#935)', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-harness-roots-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const manifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
    version: '1.0.1',
    generatedAt: '2026-10-12T00:00:00Z',
    structure: 'cli',
    projectName: 'acme',
    modules: { harness: { version: 4, managed: true } },
    fileHashes: {},
    ...overrides
  })

  it('is the project root for a harness that declares no agents: legacy projects are Claude Code’s', async () => {
    expect(await claudeSettingsRoots(dir, manifest())).toEqual(['.'])
  })

  it('is the project root when Claude Code is declared among others, and nothing when it is not', async () => {
    expect(await claudeSettingsRoots(dir, manifest({ modules: { harness: { version: 4, managed: true, agents: ['codex', 'claude-code'] } } }))).toEqual(['.'])
    expect(await claudeSettingsRoots(dir, manifest({ modules: { harness: { version: 4, managed: true, agents: ['codex'] } } }))).toEqual([])
  })

  it('is nothing without a harness, and nothing for a harness that is not managed', async () => {
    expect(await claudeSettingsRoots(dir, manifest({ modules: undefined }))).toEqual([])
    expect(await claudeSettingsRoots(dir, manifest({ modules: { harness: { version: 1, managed: false } } }))).toEqual([])
  })

  it('is nothing for a reference-only adoption, whose instructions ask the agent not to change settings', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), '# Mine\n')
    await writeFile(join(dir, 'AGENTS.md'), ADOPTION_COMMON_INSTRUCTIONS)
    expect(await claudeSettingsRoots(dir, manifest())).toEqual([])
  })

  it('is nothing for an adoption whose baseline the manifest recorded, even before the file is read', async () => {
    const { createHash } = await import('crypto')
    const hash = createHash('sha256')
      .update(await readFile(join(FIXTURES, '1.0.1', 'AGENTS.adoption.md')))
      .digest('hex')
    expect(await claudeSettingsRoots(dir, manifest({ fileHashes: { 'AGENTS.md': hash } }))).toEqual([])
  })

  it('is the root of a monorepo only: it has a single .claude', async () => {
    await mkdir(join(dir, 'apps/api/.claude'), { recursive: true })
    expect(await claudeSettingsRoots(dir, manifest({ structure: 'monorepo' }))).toEqual(['.'])
  })

  it('is each repository of a multirepo project that has a .claude, and not one without', async () => {
    await mkdir(join(dir, 'apps/acme-api/.claude'), { recursive: true })
    await mkdir(join(dir, 'apps/acme-web'), { recursive: true })
    await mkdir(join(dir, '.claude'), { recursive: true })

    expect(await claudeSettingsRoots(dir, manifest({ structure: 'multirepo' }))).toEqual(['.', 'apps/acme-api'])
  })

  // #1578 — the commands of the Jira board that only read, for a Jira project alone
  it('allows the reads of the Jira board on a Jira project, and none of its writes', async () => {
    await mkdir(join(dir, '.claude'), { recursive: true })
    const allowed = async (): Promise<string[]> => (JSON.parse(await readFile(join(dir, '.claude/settings.json'), 'utf8')) as Settings).permissions!.allow!
    await syncHarnessSettingsForProject(dir, manifest())
    expect(await allowed()).toEqual([...HARNESS_ALLOWED_COMMANDS])

    await syncHarnessSettingsForProject(dir, manifest({ workflow: { tool: 'jira' } as SaaSFoundryManifest['workflow'] }))

    const added = (await allowed()).slice(HARNESS_ALLOWED_COMMANDS.length)
    expect(added).toContain('Bash(.claude/skills/sf-tool-jira/jira-cli.sh get-ticket *)')
    expect(added.every((entry) => entry.includes('/jira-cli.sh '))).toBe(true)
    expect(added.filter((entry) => /update-status|set-complexity|comment|create-|jira-cli\.sh \*/.test(entry))).toEqual([])
  })

  it('syncs every one of its roots', async () => {
    await mkdir(join(dir, '.claude'), { recursive: true })
    await mkdir(join(dir, 'apps/acme-api/.claude'), { recursive: true })

    const results = await syncHarnessSettingsForProject(dir, manifest({ structure: 'multirepo' }))

    expect(results.map((result) => [result.path, result.status])).toEqual([
      ['.claude/settings.json', 'created'],
      ['apps/acme-api/.claude/settings.json', 'created']
    ])
  })
})

// #1486 — a refresh in the CLI's own repository keeps the three scaffold templates current: a change of a harness hook used to leave them behind,
// with the older guard line in them, and the builder re-rendered them by hand.
describe('syncScaffoldSettingsTemplates (#1486)', () => {
  let dir: string
  /** The guard line of the working branch before the queue limit rule (#1471): no release wrote it. */
  const OLD_GUARD = CLAUDE_GUARD_COMMAND.replace("|*'queue'*'limit'*", '')
  const USER_GROUP = { matcher: 'Edit', hooks: [{ type: 'command', command: './lint.sh' }] }
  const withOldGuard = (extra: object[] = []): string => {
    const settings = parsed(undefined)
    settings.hooks!.PreToolUse = [{ matcher: 'Bash|PowerShell', hooks: [{ command: OLD_GUARD }] }, ...(extra as { hooks: { command: string }[] }[])]
    return JSON.stringify(settings, null, 2)
  }
  const put = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const read = (path: string): Promise<string> => readFile(join(dir, path), 'utf8')

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-scaffold-settings-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('names the three templates the scaffold spec checks', () => {
    expect(SCAFFOLD_SETTINGS_TEMPLATES).toEqual([
      'scaffolds/overlays/monorepo/root/.claude/settings.json',
      'scaffolds/blueprints/api/.claude/settings.json',
      'scaffolds/blueprints/web/.claude/settings.json'
    ])
  })

  it('replaces the older guard line in each template of the CLI repository, keeps a project group, and writes nothing the second time', async () => {
    await put('package.json', JSON.stringify({ name: 'saasfoundryai-cli' }))
    for (const template of SCAFFOLD_SETTINGS_TEMPLATES) await put(template, withOldGuard(template.includes('/web/') ? [USER_GROUP] : []))

    const once = await syncScaffoldSettingsTemplates(dir)

    expect(once).toEqual({ written: [...SCAFFOLD_SETTINGS_TEMPLATES], warnings: [] })
    for (const template of SCAFFOLD_SETTINGS_TEMPLATES) {
      const settings = JSON.parse(await read(template)) as Settings
      expect(settings.hooks?.PreToolUse).toEqual(template.includes('/web/') ? [...CLAUDE_GUARD_HOOKS.PreToolUse, USER_GROUP] : CLAUDE_GUARD_HOOKS.PreToolUse)
    }
    expect(JSON.parse(await read(SCAFFOLD_SETTINGS_TEMPLATES[0]))).toEqual(JSON.parse(rendered(undefined).content))
    const bytes = await Promise.all(SCAFFOLD_SETTINGS_TEMPLATES.map(read))
    expect(await syncScaffoldSettingsTemplates(dir)).toEqual({ written: [], warnings: [] })
    expect(await Promise.all(SCAFFOLD_SETTINGS_TEMPLATES.map(read))).toEqual(bytes)
  })

  it('writes nothing in a dry run', async () => {
    await put('package.json', JSON.stringify({ name: 'saasfoundryai-cli' }))
    await put(SCAFFOLD_SETTINGS_TEMPLATES[1], withOldGuard())

    expect(await syncScaffoldSettingsTemplates(dir, { dryRun: true })).toEqual({ written: [SCAFFOLD_SETTINGS_TEMPLATES[1]], warnings: [] })
    expect(await read(SCAFFOLD_SETTINGS_TEMPLATES[1])).toBe(withOldGuard())
  })

  it('touches no template outside the CLI repository', async () => {
    await put('package.json', JSON.stringify({ name: 'acme' }))
    await put(SCAFFOLD_SETTINGS_TEMPLATES[1], withOldGuard())

    expect(await syncScaffoldSettingsTemplates(dir)).toEqual({ written: [], warnings: [] })
    expect(await read(SCAFFOLD_SETTINGS_TEMPLATES[1])).toBe(withOldGuard())
  })

  it('leaves a template that is not settings, and a linked one, as they are and says so', async () => {
    await put('package.json', JSON.stringify({ name: 'saasfoundryai-cli' }))
    await put(SCAFFOLD_SETTINGS_TEMPLATES[0], 'not json')
    await put('elsewhere.json', withOldGuard())
    await mkdir(dirname(join(dir, SCAFFOLD_SETTINGS_TEMPLATES[1])), { recursive: true })
    await symlink(join(dir, 'elsewhere.json'), join(dir, SCAFFOLD_SETTINGS_TEMPLATES[1]))

    const result = await syncScaffoldSettingsTemplates(dir)

    expect(result.written).toEqual([])
    expect(result.warnings).toEqual([`${SCAFFOLD_SETTINGS_TEMPLATES[0]} is not valid JSON: left as it is.`, `${SCAFFOLD_SETTINGS_TEMPLATES[1]} is a link or not a regular file: left as it is.`])
    expect(await read(SCAFFOLD_SETTINGS_TEMPLATES[0])).toBe('not json')
    expect(await read('elsewhere.json')).toBe(withOldGuard())
  })
})
