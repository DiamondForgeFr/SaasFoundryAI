import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BUILT_IN_TOOLS,
  buildClaudeArguments,
  buildClaudeEnvironment,
  buildClaudeSettings,
  CLAUDE_MINIMUM_VERSION,
  createClaudeAdapter,
  expectedPermissionMode,
  flagsOf,
  HIDDEN_FROM_HELP,
  INSTRUCTION_FILE_NAMES,
  instructionFilesOnTheWay,
  NEUTRALISING_ENVIRONMENT,
  SCRUB_ENVIRONMENT,
  scrubsSubprocessEnvironment,
  toolsFor
} from '../../../../tests/bench/adapters/claude'
import {
  BUILT_IN_PLUGINS,
  checkInit,
  compareVersions,
  deniedWritesOf,
  deniedWritesOfTranscript,
  describeInit,
  refusePlugin,
  relativeToWorkspace,
  StreamReader,
  staysUnderRoot,
  summariseResult,
  writesOfTranscript
} from '../../../../tests/bench/adapters/claude-stream'
import type { ProviderRunRequest } from '../../../../tests/bench/adapters/types'
import type { Candidate } from '../../../../tests/bench/types'
import { makeStub, RECORDED_HELP } from '../../../__tests__/helpers/bench-fixtures'

// #934 — no spec of the bench calls a model: `claude` is a stub that prints a recorded result and records how it was called.

const POISONED_ENVIRONMENT: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: '/home/developer',
  USER: 'developer',
  LANG: 'en_US.UTF-8',
  ANTHROPIC_API_KEY: 'sk-ant-api-secret-value',
  ANTHROPIC_AUTH_TOKEN: 'auth-token-secret-value',
  ANTHROPIC_BASE_URL: 'https://proxy.example.test',
  CLAUDE_CODE_EFFORT_LEVEL: 'low',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-secret-value',
  GH_TOKEN: 'ghp_secret_value',
  GITHUB_TOKEN: 'ghs_secret_value',
  SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
  NPM_TOKEN: 'npm-secret-value'
}

const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_EFFORT_LEVEL', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN']

describe('the arguments of a Claude Code run', () => {
  const args = buildClaudeArguments({ model: 'claude-sonnet-5-6', effort: 'high', capUsd: '1.5', maxTurns: 40, settings: '{"permissions":{}}' })
  const valueOf = (flag: string): string | undefined => args[args.indexOf(flag) + 1]

  it('runs the subscription login: no --bare, no key, no permission bypass', () => {
    expect(args).not.toContain('--bare')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args.join(' ')).not.toMatch(/api-key|apikey|token/i)
  })

  it('passes the model, the effort, the cap of this run and the turn limit', () => {
    expect(valueOf('--model')).toBe('claude-sonnet-5-6')
    expect(valueOf('--effort')).toBe('high')
    expect(valueOf('--max-budget-usd')).toBe('1.5')
    expect(valueOf('--max-turns')).toBe('40')
  })

  it('neutralises the replayed tree and the user configuration', () => {
    expect(args).toContain('--safe-mode')
    expect(args).toContain('--strict-mcp-config')
    expect(valueOf('--mcp-config')).toBe('{"mcpServers":{}}')
    expect(valueOf('--setting-sources')).toBe('project')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--no-session-persistence')
    expect(valueOf('--permission-mode')).toBe('dontAsk')
    expect(valueOf('--permission-prompts')).toBe('none')
  })

  it('gives the model six built-in tools and denies the network, the subagents and every MCP tool', () => {
    expect(valueOf('--tools')).toBe(BUILT_IN_TOOLS.join(','))
    expect(valueOf('--allowedTools')).toBe(BUILT_IN_TOOLS.join(','))
    const denied = (valueOf('--disallowedTools') ?? '').split(',')
    expect(denied).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Agent', 'Task', 'mcp__*']))
  })

  it('gives the model the file tools only with no shell (--shell none), and denies the shell by name', () => {
    const none = buildClaudeArguments({ model: 'm', effort: 'high', capUsd: '1', maxTurns: 1, settings: '{}', tools: toolsFor('none') })
    expect(none[none.indexOf('--tools') + 1]).toBe('Edit,Glob,Grep,Read,Write')
    expect(none[none.indexOf('--allowedTools') + 1]).toBe('Edit,Glob,Grep,Read,Write')
    expect((none[none.indexOf('--disallowedTools') + 1] ?? '').split(',')).toContain('Bash')
    expect(toolsFor('sandboxed')).toEqual(BUILT_IN_TOOLS)
    const settings = buildClaudeSettings({ protectedPaths: [], deniedRoots: [], reopened: [], home: '/Users/dev', shell: 'none' }) as { permissions: { allow: string[]; deny: string[] } }
    expect(settings.permissions.allow).toEqual(['Edit', 'Glob', 'Grep', 'Read', 'Write'])
    expect(settings.permissions.deny).toContain('Bash')
    expect((buildClaudeSettings({ protectedPaths: [], deniedRoots: [], reopened: [], home: '/Users/dev' }) as typeof settings).permissions.deny).not.toContain('Bash')
  })

  it('keeps the prompt out of the argument list: it goes through stdin', () => {
    const marked = buildClaudeArguments({ model: 'm', effort: 'high', capUsd: '1', maxTurns: 1, settings: '{}' })
    expect(marked.filter((arg) => arg.length > 200)).toEqual([])
  })

  it('uses only flags the recorded `claude --help` of Claude Code 2.1.357 lists', () => {
    expect(RECORDED_HELP).toContain('Usage: claude')
    const listed = (flag: string): boolean => new RegExp(`(^|[\\s,])${flag}([\\s,<\\[]|$)`, 'm').test(RECORDED_HELP)
    const unlisted = flagsOf(args).filter((flag) => !listed(flag))
    // `--max-turns` is documented and hidden from `--help`: the one flag the check does not ask the help for. Any other is a defect.
    expect(unlisted).toEqual([...HIDDEN_FROM_HELP])
  })

  it('asks for a version that has every flag, setting and variable it relies on', () => {
    expect(compareVersions(CLAUDE_MINIMUM_VERSION, '2.1.285')).toBe(0)
    expect(compareVersions('2.1.357', CLAUDE_MINIMUM_VERSION)).toBeGreaterThan(0)
    expect(compareVersions('2.1.9', '2.1.285')).toBeLessThan(0)
  })
})

describe('the settings of a Claude Code run', () => {
  const settings = buildClaudeSettings({
    protectedPaths: ['/Users/dev/repo', '/Users/dev/repo/.git'],
    deniedRoots: ['/private/tmp'],
    reopened: ['/Users/dev/.nvm/versions/node/v22/bin/node'],
    home: '/Users/dev'
  }) as {
    permissions: { deny: string[]; defaultMode: string; blockReadsOutsideWorkingDirectories: boolean; blockWritesOutsideWorkingDirectories: boolean; denyInsteadOfPrompting: boolean }
    sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; network: { allowedDomains: string[] }; filesystem: { denyRead: string[]; allowRead: string[] } }
    disableAllHooks: boolean
    autoMemoryEnabled: boolean
  }

  it('runs commands in the OS sandbox or not at all, with no network host allowed', () => {
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } })
  })

  it('hides the checkout of the repository, its git directory and the worktrees it hangs from', () => {
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/Users/dev/repo', '/Users/dev/repo/.git']))
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(//Users/dev/repo/**)', 'Read(//Users/dev/repo/.git/**)']))
  })

  it('re-opens the node binary and nothing around it: the folder beside it holds the global install of this CLI, with the fixes', () => {
    expect(settings.sandbox.filesystem.allowRead).toEqual(['/Users/dev/.nvm/versions/node/v22/bin/node'])
    expect(JSON.stringify(settings.sandbox.filesystem.allowRead)).not.toContain('lib/node_modules')
    expect(settings.sandbox.filesystem.allowRead).not.toContain('/Users/dev/.nvm/versions/node/v22')
  })

  it('names the credential files of the developer in the read block, whatever else the block re-opens', () => {
    for (const path of ['.ssh', '.aws', '.gnupg', '.netrc', '.npmrc', '.git-credentials', '.gitconfig', '.config/gh', '.config/git', '.claude.json', '.claude/.credentials.json', 'Library/Keychains'])
      expect(settings.sandbox.filesystem.denyRead).toContain(`/Users/dev/${path}`)
  })

  it('refuses reads and writes outside the workspace and never prompts', () => {
    expect(settings.permissions).toMatchObject({ defaultMode: 'dontAsk', blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, denyInsteadOfPrompting: true })
  })

  it('denies publishing and fetching commands as defence in depth', () => {
    for (const command of ['git push', 'git remote', 'git fetch', 'gh', 'curl', 'wget', 'ssh', 'npm publish', 'security']) expect(settings.permissions.deny).toContain(`Bash(${command} *)`)
  })

  it('turns hooks and memory off', () => {
    expect(settings.disableAllHooks).toBe(true)
    expect(settings.autoMemoryEnabled).toBe(false)
  })
})

describe('the environment of a Claude Code run', () => {
  it('is built from an allowlist: no key, token, SSH agent, proxy or effort override of the developer reaches the model', () => {
    const environment = buildClaudeEnvironment(POISONED_ENVIRONMENT, { runDirectory: '/tmp/run', auth: 'login', tmp: '/tmp/run/tmp' })
    for (const name of SECRET_NAMES) expect(environment).not.toHaveProperty(name)
    expect(environment).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    expect(Object.values(environment).join('\n')).not.toMatch(/secret-value|sk-ant|ghp_/)
    expect(environment).not.toHaveProperty('PATH')
  })

  it('keeps the login home and carries every neutralising variable', () => {
    const environment = buildClaudeEnvironment(POISONED_ENVIRONMENT, { runDirectory: '/tmp/run', auth: 'login', tmp: '/tmp/run/tmp' })
    expect(environment).toMatchObject({ HOME: '/home/developer', TMPDIR: '/tmp/run/tmp', ...NEUTRALISING_ENVIRONMENT })
    expect(environment.CLAUDE_CODE_SAFE_MODE).toBe('1')
    expect(environment.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK).toBe('1')
    expect(environment.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
  })

  it('runs a token login in a private home and configuration directory, and says so when the token is missing', () => {
    const environment = buildClaudeEnvironment(POISONED_ENVIRONMENT, { runDirectory: '/tmp/run', auth: 'token', tmp: '/tmp/run/tmp' })
    expect(environment).toMatchObject({ HOME: '/tmp/run/home', CLAUDE_CONFIG_DIR: '/tmp/run/home/.claude', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-secret-value' })
    expect(environment).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(() => buildClaudeEnvironment({ HOME: '/home/developer' }, { runDirectory: '/tmp/run', auth: 'token', tmp: '/tmp/run/tmp' })).toThrow('CLAUDE_CODE_OAUTH_TOKEN')
  })
})

describe('what the session report must show before a run goes on', () => {
  const expectation = { cwd: '/work/space', model: 'claude-sonnet-5-6', tools: BUILT_IN_TOOLS, minimumVersion: CLAUDE_MINIMUM_VERSION }
  const good = {
    type: 'system',
    subtype: 'init',
    cwd: '/work/space',
    model: 'claude-sonnet-5-6',
    tools: [...BUILT_IN_TOOLS, 'EndConversation'],
    mcp_servers: [],
    plugins: [],
    skills: [],
    slash_commands: [],
    permissionMode: 'dontAsk',
    sandbox_enabled: true,
    apiKeySource: 'none',
    claude_code_version: '2.1.357'
  }

  it('accepts a bare session', () => {
    expect(checkInit(good, expectation)).toEqual([])
    expect(checkInit({ ...good, model: 'claude-sonnet-5-6[1m]', apiKeySource: '/login managed key' }, expectation)).toEqual([])
  })

  it.each([
    ['another working directory', { cwd: '/elsewhere' }, 'working directory'],
    ['a permission mode that prompts', { permissionMode: 'default' }, 'permission mode'],
    ['an MCP server', { mcp_servers: [{ name: 'github', status: 'connected' }] }, 'MCP servers loaded: github'],
    ['no list of MCP servers', { mcp_servers: undefined }, 'MCP servers'],
    [
      'a plugin that is not built in',
      { plugins: [{ name: 'obsidian-vault', path: '/home/developer/.claude/plugins/obsidian-vault', source: 'obsidian-vault@market' }] },
      'plugin not accepted: obsidian-vault is not built in'
    ],
    ['a plugin that says builtin and comes from elsewhere', { plugins: [{ name: 'cc-plugin-verbs', path: 'builtin', source: 'cc-plugin-verbs@market' }] }, 'does not come from @builtin'],
    ['a built-in plugin nobody has read', { plugins: [{ name: 'cc-plugin-new', path: 'builtin', source: 'cc-plugin-new@builtin' }] }, 'built in but not in the list read on Claude Code 2.1.357'],
    ['a sandbox that is not on (the settings may have been ignored)', { sandbox_enabled: false }, 'sandbox is not enabled'],
    ['an auto mode that something else turned off', { auto_mode_off_by: 'policy' }, 'auto mode is off by "policy"'],
    ['a skill', { skills: ['sf-workflow'] }, 'skills loaded: sf-workflow'],
    ['a tool nobody allowed', { tools: [...BUILT_IN_TOOLS, 'WebFetch'] }, 'tools beyond the allowed ones: WebFetch'],
    ['another model', { model: 'claude-opus-5-5' }, 'not claude-sonnet-5-6'],
    ['an API key as the credential', { apiKeySource: 'ANTHROPIC_API_KEY' }, 'would bill an API key'],
    ['an API key helper as the credential', { apiKeySource: 'apiKeyHelper' }, 'would bill an API key'],
    ['no version', { claude_code_version: undefined }, 'does not name the Claude Code version'],
    ['a Claude Code that is too old', { claude_code_version: '2.1.100' }, 'older than 2.1.285']
  ])('stops the run on %s', (_name, change, expected) => {
    const problems = checkInit({ ...good, ...change }, expectation)
    expect(problems.join('\n')).toContain(expected)
  })
})

describe('the session report of a real Claude Code 2.1.357 (read with `npm run bench -- init-report`, redacted)', () => {
  const real = JSON.parse(readFileSync(join(__dirname, '../../../../tests/bench/fixtures/init-report-2.1.357.json'), 'utf8')) as Record<string, unknown>
  const expectation = { cwd: real.cwd as string, model: 'claude-haiku-5-5', tools: BUILT_IN_TOOLS, minimumVersion: CLAUDE_MINIMUM_VERSION }
  /** What the host printed when the pilot ran with the environment scrub: `default`, and the reason. */
  const scrubbed = { ...real, permissionMode: 'default', auto_mode_off_by: 'subprocess_env_scrub' }

  it('is accepted as it is: dontAsk, the seven built-in plugins, no MCP server, no skill, the sandbox on, the login as the credential', () => {
    expect(checkInit(real, expectation)).toEqual([])
    expect((real.plugins as unknown[]).length).toBe(BUILT_IN_PLUGINS.names.length)
    expect(real).toMatchObject({ permissionMode: 'dontAsk', sandbox_enabled: true, apiKeySource: 'none', mcp_servers: [], skills: [] })
  })

  it('shows that the scrub is what moved the host to default: the report with it is refused unless the run asked for the scrub', () => {
    expect(checkInit(scrubbed, expectation).join('\n')).toContain('the permission mode is "default", not dontAsk')
    expect(checkInit(scrubbed, expectation).join('\n')).toContain('auto mode is off by "subprocess_env_scrub", which the run did not ask for')
    expect(checkInit(scrubbed, { ...expectation, permissionMode: 'default', scrubbed: true })).toEqual([])
    expect(checkInit({ ...scrubbed, auto_mode_off_by: undefined }, { ...expectation, permissionMode: 'default', scrubbed: true }).join('\n')).toContain('does not say the scrub is why')
  })

  it('refuses a plugin that is not one of the built-in list, whatever its path says', () => {
    const plugins = [...(real.plugins as unknown[]), { name: 'obsidian-vault', path: 'builtin', source: 'obsidian-vault@builtin' }]
    expect(checkInit({ ...real, plugins }, expectation).join('\n')).toContain('obsidian-vault is built in but not in the list read on Claude Code 2.1.357')
    expect(refusePlugin({ name: 'cc-plugin-verbs', path: '/somewhere/else', source: 'cc-plugin-verbs@builtin' })).toContain('is not built in')
    expect(refusePlugin('cc-plugin-verbs')).toContain('is not built in')
  })

  it('names the inbox socket of the session and the cause of the mode, so that they are read, not guessed', () => {
    expect(describeInit(real).join('\n')).toContain('messaging socket: /tmp/cc-socks/12345.sock')
    expect(describeInit(scrubbed).join('\n')).toContain('auto mode off by: subprocess_env_scrub')
    expect(describeInit(null)).toEqual(['the host printed no session report'])
  })
})

describe('what keeps the host in dontAsk, and what each mode gives up for it', () => {
  it('leaves the environment scrub out wherever there is nothing for it to strip, and keeps it for a token with a shell', () => {
    expect(scrubsSubprocessEnvironment('login', 'sandboxed')).toBe(false)
    expect(scrubsSubprocessEnvironment('login', 'none')).toBe(false)
    expect(scrubsSubprocessEnvironment('token', 'none')).toBe(false)
    expect(scrubsSubprocessEnvironment('token', 'sandboxed')).toBe(true)
    expect(expectedPermissionMode('login', 'sandboxed')).toBe('dontAsk')
    expect(expectedPermissionMode('token', 'sandboxed')).toBe('default')
  })

  it('puts CLAUDE_CODE_SUBPROCESS_ENV_SCRUB in the environment of a token run with a shell and in no other', () => {
    const base = { runDirectory: '/tmp/run', tmp: '/tmp/run/tmp' }
    expect(buildClaudeEnvironment(POISONED_ENVIRONMENT, { ...base, auth: 'login', shell: 'sandboxed' })).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
    expect(buildClaudeEnvironment(POISONED_ENVIRONMENT, { ...base, auth: 'login' })).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
    expect(buildClaudeEnvironment(POISONED_ENVIRONMENT, { ...base, auth: 'token', shell: 'none' })).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
    expect(buildClaudeEnvironment(POISONED_ENVIRONMENT, { ...base, auth: 'token', shell: 'sandboxed' })).toMatchObject(SCRUB_ENVIRONMENT)
    expect(NEUTRALISING_ENVIRONMENT).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
  })

  it('lists the instruction files on the way from the folder of the workspaces up to the root, so that the developer sees what the proof is about', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-way-')))
    try {
      mkdirSync(join(base, 'a', 'b', '.claude'), { recursive: true })
      writeFileSync(join(base, 'a', 'AGENTS.md'), 'instructions')
      writeFileSync(join(base, 'a', 'b', '.claude', 'CLAUDE.md'), 'memory')
      const found = await instructionFilesOnTheWay(join(base, 'a', 'b'))
      expect(found).toEqual(expect.arrayContaining([join(base, 'a', 'AGENTS.md'), join(base, 'a', 'b', '.claude', 'CLAUDE.md')]))
      expect(found.indexOf(join(base, 'a', 'b', '.claude', 'CLAUDE.md'))).toBeLessThan(found.indexOf(join(base, 'a', 'AGENTS.md')))
      expect(INSTRUCTION_FILE_NAMES).toEqual(['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('refuses the messages of the other sessions, the Unix sockets and the AGENTS.md of the folders above the workspace in the settings of every run', () => {
    const settings = buildClaudeSettings({ protectedPaths: [], deniedRoots: [], reopened: [], home: '/home/developer' }) as unknown as {
      crossSessionInbound: string
      sandbox: { network: Record<string, unknown> }
      pluginConfigs: Record<string, { options: { instructionFiles: string } }>
      permissions: { denyInsteadOfPrompting: boolean }
    }
    expect(settings.crossSessionInbound).toBe('refuse')
    expect(settings.sandbox.network).toMatchObject({ allowedDomains: [], allowUnixSockets: [], allowAllUnixSockets: false })
    expect(settings.pluginConfigs['cc-plugin-agents-md@builtin'].options.instructionFiles).toBe('managed-only')
    expect(settings.permissions.denyInsteadOfPrompting).toBe(true)
  })
})

describe('the writes the host refused', () => {
  const result = (...denials: { tool_name: string; file_path?: string; notebook_path?: string }[]) => ({
    type: 'result',
    permission_denials: denials.map(({ tool_name, ...input }, index) => ({ tool_name, tool_use_id: `t${index}`, tool_input: input }))
  })

  it('reads the denied file edits of the result, and no other denial', () => {
    expect(
      deniedWritesOf(
        result(
          { tool_name: 'Edit', file_path: '/w/a.ts' },
          { tool_name: 'Write', file_path: '/w/b.ts' },
          { tool_name: 'MultiEdit', file_path: '/w/c.ts' },
          { tool_name: 'NotebookEdit', notebook_path: '/w/d.ipynb' },
          { tool_name: 'Bash' },
          { tool_name: 'Read', file_path: '/w/e.ts' }
        )
      )
    ).toEqual([
      { tool: 'Edit', path: '/w/a.ts' },
      { tool: 'Write', path: '/w/b.ts' },
      { tool: 'MultiEdit', path: '/w/c.ts' },
      { tool: 'NotebookEdit', path: '/w/d.ipynb' }
    ])
    expect(deniedWritesOf({ type: 'result' })).toEqual([])
  })

  it("makes a path the repository's only when it is under the workspace the host reports: relative to it, or below one of its roots", () => {
    expect(relativeToWorkspace('/real/run/work/src/index.ts', ['/real/run/work'])).toBe('src/index.ts')
    expect(relativeToWorkspace('./src/index.ts', [])).toBe('src/index.ts')
    expect(relativeToWorkspace('src/index.ts', ['/real/run/work'])).toBe('src/index.ts')
  })

  // The model chooses the paths it asks for. Anything that is not, character for character, a path of THIS workspace is no file of the task: no regex fallback
  // on the name of another bench's folder, no `..` that a person would resolve into the workspace.
  it('does not take for a file of the workspace the folder of another bench, a `..`, a path outside the roots, or the root itself', () => {
    const roots = ['/real/run/work']
    expect(relativeToWorkspace('/private/tmp/x/sf-bench-ab12/work/src/config-engine/a.ts', roots)).toBeNull()
    expect(relativeToWorkspace('/private/tmp/x/sf-bench-ab12/work/.claude/skills/a.sh', [])).toBeNull()
    expect(relativeToWorkspace('src/config-engine/../../../../../etc/x', roots)).toBeNull()
    expect(relativeToWorkspace('/real/run/work/src/../../elsewhere/x', roots)).toBeNull()
    expect(relativeToWorkspace('/real/run/work-other/src/a.ts', roots)).toBeNull()
    expect(relativeToWorkspace('/real/run/work', roots)).toBeNull()
    expect(relativeToWorkspace('', roots)).toBeNull()
  })

  it('follows a link: a path that is inside lexically but leads out of the real root is not a file of the workspace', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-link-')))
    try {
      mkdirSync(join(base, 'work', 'src'), { recursive: true })
      mkdirSync(join(base, 'elsewhere'))
      symlinkSync(join(base, 'elsewhere'), join(base, 'work', 'linked'))
      const real = join(base, 'work')
      expect(staysUnderRoot(real, 'src/new-file.ts')).toBe(true)
      expect(staysUnderRoot(real, 'src/deeper/new-file.ts')).toBe(true)
      expect(staysUnderRoot(real, 'linked/file.ts')).toBe(false)
      expect(staysUnderRoot(real, 'linked')).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('reads them from a recorded transcript, which is how the report reads a ledger that did not list them: against the workspace that transcript reports', () => {
    const transcript = [
      JSON.stringify({ type: 'system', subtype: 'init', cwd: '/tmp/a/sf-bench-0001/work' }),
      'not json at all',
      JSON.stringify(result({ tool_name: 'Edit', file_path: '/tmp/a/sf-bench-0001/work/.claude/skills/x.sh' }, { tool_name: 'Edit', file_path: '/tmp/a/sf-bench-0001/work/.claude/skills/x.sh' }))
    ].join('\n')
    expect(deniedWritesOfTranscript(transcript)).toEqual(['.claude/skills/x.sh'])
    expect(deniedWritesOfTranscript('')).toEqual([])
    // The same denial in a transcript that reports no workspace, or another one, names a file of no workspace here.
    const elsewhere = [
      JSON.stringify({ type: 'system', subtype: 'init', cwd: '/tmp/b/sf-bench-0002/work' }),
      JSON.stringify(result({ tool_name: 'Edit', file_path: '/tmp/a/sf-bench-0001/work/src/x.ts' }))
    ].join('\n')
    expect(deniedWritesOfTranscript(elsewhere)).toEqual([])
    expect(writesOfTranscript(elsewhere).outside).toEqual(['/tmp/a/sf-bench-0001/work/src/x.ts'])
  })

  it('tells what the session wrote with success from what the host refused: a write tool call whose result is not an error', () => {
    const call = (id: string, tool: string, file: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input: { file_path: file } }] } })
    const answer = (id: string, isError: boolean) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(isError ? { is_error: true } : {}) }] } })
    const transcript = [
      { type: 'system', subtype: 'init', cwd: '/w' },
      call('a', 'Edit', '/w/src/done.ts'),
      answer('a', false),
      call('b', 'Write', '/w/src/refused.ts'),
      answer('b', true),
      call('c', 'Read', '/w/src/read.ts'),
      answer('c', false),
      call('d', 'Edit', '/elsewhere/src/x.ts'),
      answer('d', false),
      result({ tool_name: 'Write', file_path: '/w/src/refused.ts' })
    ]
      .map((line) => JSON.stringify(line))
      .join('\n')
    expect(writesOfTranscript(transcript)).toEqual({ denied: ['src/refused.ts'], written: ['src/done.ts'], outside: [] })
  })
})

describe('reading the stream and its result', () => {
  it('splits lines across chunks and counts what is not JSON', () => {
    const reader = new StreamReader()
    expect(reader.push('{"type":"sys')).toEqual([])
    expect(reader.push('tem"}\nnot json\n{"type":"result"}')).toEqual([{ type: 'system' }])
    expect(reader.end()).toEqual([{ type: 'result' }])
    expect(reader.malformedLines).toBe(1)
  })

  it('reads the cost estimate, the usage per model and the price basis from the result', () => {
    const summary = summariseResult({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 7,
      duration_ms: 4100,
      duration_api_ms: 3900,
      total_cost_usd: 0.42,
      permission_denials: [{}, {}],
      modelUsage: { 'claude-sonnet-5-6': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: 0.42, costBasis: 'list' } }
    })
    expect(summary).toMatchObject({ totalCostUsd: 0.42, subtype: 'success', numTurns: 7, apiDurationMs: 3900, answeredModels: ['claude-sonnet-5-6'], permissionDenials: 2 })
    expect(summary.usage['claude-sonnet-5-6']).toEqual({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, costUsd: 0.42, priceBasis: 'list' })
  })

  it('reports a missing cost and an unreported price basis as such', () => {
    const summary = summariseResult({ type: 'result', modelUsage: { m: { inputTokens: 1 } } })
    expect(summary.totalCostUsd).toBeNull()
    expect(summary.usage.m.priceBasis).toBe('unreported')
  })
})

describe('the Claude Code adapter against a stub binary', () => {
  let root: string
  const candidate: Candidate = { provider: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high', capUsd: '1.5' }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-adapter-')))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const request = (overrides: Partial<ProviderRunRequest> = {}): ProviderRunRequest => {
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(root, 'tmp'), { recursive: true })
    return {
      candidate,
      cwd,
      tmp: join(root, 'tmp'),
      prompt: '# Ticket #1: do the thing\nsecret-prompt-body',
      maxTurns: 40,
      deadline: Date.now() + 60_000,
      protectedPaths: ['/Users/dev/repo'],
      ...overrides
    }
  }
  const adapterFor = (scenario: Record<string, unknown>) => {
    const stub = makeStub(join(root, 'stub'), scenario)
    return { stub, adapter: createClaudeAdapter({ claudeBin: stub.bin, ambient: { ...POISONED_ENVIRONMENT, PATH: process.env.PATH }, managedSettingsDirectories: [] }) }
  }

  it('passes the prompt on stdin and nothing of the developer environment in the process environment', async () => {
    const { stub, adapter } = adapterFor({})
    const outcome = await adapter.run(request())
    expect(outcome.status).toBe('completed')
    const [call] = stub.calls()
    expect(call.prompt).toContain('secret-prompt-body')
    expect(call.args.join(' ')).not.toContain('secret-prompt-body')
    for (const name of SECRET_NAMES) expect(call.env).not.toHaveProperty(name)
    expect(call.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    expect(JSON.stringify(call.env)).not.toMatch(/secret-value|sk-ant|ghp_/)
    expect(call.env.CLAUDE_CODE_SAFE_MODE).toBe('1')
    expect(call.args).toEqual(expect.arrayContaining(['--effort', 'high', '--max-budget-usd', '1.5', '--model', 'claude-sonnet-5-6']))
  })

  it('lists the writes the host refused, as paths of the repository, from the result of the session', async () => {
    const cwd = join(root, 'work')
    const { adapter } = adapterFor({
      denials: [
        { tool: 'Edit', path: '.claude/skills/sf-workflow/workflow-cli.sh' },
        { tool: 'Write', path: join(cwd, 'src/index.ts') },
        // Not a write: a refused Bash or Read is not an edit of a file.
        { tool: 'Bash', path: 'ignored' }
      ]
    })
    const outcome = await adapter.run(request())
    expect([...(outcome.deniedWrites ?? [])].sort()).toEqual(['.claude/skills/sf-workflow/workflow-cli.sh', 'src/index.ts'])
  })

  it('lists no refused write for a session the host let write', async () => {
    const { adapter } = adapterFor({})
    expect((await adapter.run(request())).deniedWrites ?? []).toEqual([])
  })

  // A model chooses the paths it asks for: only a path under the real root of ITS workspace is a file of the task. The rest is named apart, never counted.
  it('counts a refused write only when it is under the real root of the workspace: not the folder of another bench, not a `..`, not a link out', async () => {
    const { adapter } = adapterFor({
      denials: [
        { tool: 'Edit', path: '{cwd}/src/config-engine/inside.ts' },
        { tool: 'Edit', path: '/somewhere/sf-bench-other/work/src/config-engine/other.ts', raw: true },
        { tool: 'Edit', path: 'src/config-engine/../../../../../etc/x', raw: true },
        { tool: 'Edit', path: '{cwd}/src/../../elsewhere/x.ts', raw: true },
        { tool: 'Edit', path: '{cwd}/linked/leaves.ts' }
      ],
      writes: [{ tool: 'Write', path: 'src/written.ts' }]
    })
    const outsideRequest = request()
    mkdirSync(join(root, 'elsewhere'), { recursive: true })
    symlinkSync(join(root, 'elsewhere'), join(outsideRequest.cwd, 'linked'))
    const outcome = await adapter.run(outsideRequest)
    expect(outcome.deniedWrites).toEqual(['src/config-engine/inside.ts'])
    expect(outcome.writtenFiles).toEqual(['src/written.ts'])
    expect(outcome.deniedOutside).toEqual(expect.arrayContaining(['/somewhere/sf-bench-other/work/src/config-engine/other.ts', 'src/config-engine/../../../../../etc/x']))
    expect(outcome.deniedOutside).toHaveLength(4)
    expect(outcome.notes.join('\n')).toContain('the host refused a write outside this workspace')
  })

  it('reads the cost, the answering model and the turns from the result', async () => {
    const { adapter } = adapterFor({ cost: 0.42, turns: 9 })
    const outcome = await adapter.run(request())
    expect(outcome).toMatchObject({ status: 'completed', totalCostUsd: 0.42, answeredModels: ['claude-sonnet-5-6'], numTurns: 9, cliVersion: '2.1.357', apiKeySource: 'none' })
    expect(outcome.usage['claude-sonnet-5-6'].priceBasis).toBe('list')
  })

  it('ends the process at the session report when it is only asked for the report: no result, no cost, the report and what is wrong in it', async () => {
    const { adapter, stub } = adapterFor({ hang: true, init: { permissionMode: 'default' } })
    const outcome = await adapter.run(request({ stopAtInit: true }))
    expect(outcome.status).toBe('init-read')
    expect(outcome.init).toMatchObject({ permissionMode: 'default', sandbox_enabled: true })
    expect(outcome.initProblems?.join('\n')).toContain('the permission mode is "default", not dontAsk')
    expect(outcome.totalCostUsd).toBeNull()
    expect(stub.calls()).toHaveLength(1)
  })

  it('runs a login session in dontAsk with no scrub, and a token session with a shell in default with the scrub, each accepted as the real host reports it', async () => {
    const login = adapterFor({})
    expect((await login.adapter.run(request())).status).toBe('completed')
    expect(login.stub.calls()[0].env).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')
    expect(login.stub.calls()[0].args).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk', '--permission-prompts', 'none']))

    const stub = makeStub(join(root, 'stub-token'), {})
    const token = createClaudeAdapter({ claudeBin: stub.bin, auth: 'token', shell: 'sandboxed', ambient: { ...POISONED_ENVIRONMENT, PATH: process.env.PATH }, managedSettingsDirectories: [] })
    expect((await token.run(request())).status).toBe('completed')
    expect(stub.calls()[0].env).toMatchObject({ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' })
    expect(stub.calls()[0].args).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk', '--permission-prompts', 'none']))
  })

  it.each([
    ['an MCP server loaded', { init: { mcp_servers: [{ name: 'github', status: 'connected' }] } }, 'MCP servers loaded'],
    ['a hook ran', { emitHook: true }, 'a hook ran'],
    ['the session bills an API key', { init: { apiKeySource: 'ANTHROPIC_API_KEY' } }, 'API key'],
    ['the session answers as another model', { init: { model: 'claude-opus-5-5' } }, 'not claude-sonnet-5-6'],
    ['a skill loaded', { init: { skills: ['sf-workflow'] } }, 'skills loaded']
  ])('ends the run as isolation-failed when %s, and spends nothing it could have avoided', async (_name, scenario, expected) => {
    const { adapter } = adapterFor({ ...scenario, hang: true })
    const outcome = await adapter.run(request())
    expect(outcome.status).toBe('isolation-failed')
    expect(outcome.reason).toContain(expected)
    expect(outcome.totalCostUsd).toBeNull()
  })

  it('keeps a run answered by another model than the one asked for out of the results', async () => {
    const { adapter } = adapterFor({ answeredBy: ['claude-opus-5-5'] })
    const outcome = await adapter.run(request())
    expect(outcome.status).toBe('invalid-model')
    expect(outcome.answeredModels).toEqual(['claude-opus-5-5'])
  })

  it('records a run that ends without a result as an error', async () => {
    const { adapter } = adapterFor({ noResult: true })
    const outcome = await adapter.run(request())
    expect(outcome.status).toBe('error')
    expect(outcome.reason).toContain('without a result')
  })

  it('ends a run at its deadline as a cut-off attempt that may have spent up to its cap, not as an error of the host', async () => {
    const { adapter } = adapterFor({ hang: true })
    const outcome = await adapter.run(request({ deadline: Date.now() + 1500 }))
    expect(outcome.status).toBe('cut-off')
    expect(outcome.chargeAtCap).toBe(true)
    expect(outcome.totalCostUsd).toBeNull()
    expect(outcome.reason).toContain('deadline')
  }, 30_000)

  it.each(['error_max_budget_usd', 'error_max_turns'])('reports a run that stopped on %s as a cut-off attempt, with the cost the host reported', async (subtype) => {
    const { adapter } = adapterFor({ subtype, cost: 0.4 })
    const outcome = await adapter.run(request())
    expect(outcome).toMatchObject({ status: 'cut-off', totalCostUsd: 0.4, subtype })
    expect(outcome.chargeAtCap).toBeUndefined()
    expect(outcome.reason).toContain(subtype)
  })

  it('reports a session the host ended in error as an error, not as an attempt', async () => {
    const { adapter } = adapterFor({ isError: true, cost: 0.2 })
    const outcome = await adapter.run(request())
    expect(outcome.status).toBe('error')
    expect(outcome.reason).toContain('ended the session in error')
  })

  describe('the models of a run', () => {
    it('does not stop for a helper model: the main turns count, and the helper cost stays in the total', async () => {
      // Claude Code makes its own small requests (a title, a summary) with a helper model.
      const { adapter } = adapterFor({ cost: 0.4, helpers: [{ model: 'claude-haiku-5-5', cost: 0.01 }] })
      const outcome = await adapter.run(request())
      expect(outcome).toMatchObject({ status: 'completed', answeredModels: ['claude-sonnet-5-6'], helperModels: ['claude-haiku-5-5'] })
      expect(outcome.totalCostUsd).toBeCloseTo(0.41, 6)
    })

    it('stops when the helper is not one: another model that carried the conversation is a fallback', async () => {
      const { adapter } = adapterFor({ cost: 0.1, helpers: [{ model: 'claude-opus-5-5', cost: 0.5 }] })
      const outcome = await adapter.run(request())
      expect(outcome.status).toBe('invalid-model')
      expect(outcome.answeredModels).toEqual(['claude-opus-5-5'])
      expect(outcome.helperModels).toEqual(['claude-sonnet-5-6'])
    })
  })

  it('charges a run at its cap when a hook ran, since nothing says what the hook did', async () => {
    const { adapter } = adapterFor({ emitHook: true, hang: true })
    const outcome = await adapter.run(request())
    expect(outcome).toMatchObject({ status: 'isolation-failed', chargeAtCap: true })
  })

  it('does not charge an isolation failure found at the session report, before any model request', async () => {
    const { adapter } = adapterFor({ init: { mcp_servers: [{ name: 'github', status: 'connected' }] }, hang: true })
    const outcome = await adapter.run(request())
    expect(outcome).toMatchObject({ status: 'isolation-failed' })
    expect(outcome.chargeAtCap).toBeFalsy()
  })

  it('ends the model process and its whole group when the bench is interrupted', async () => {
    const { stub, adapter } = adapterFor({ hang: true })
    const controller = new AbortController()
    let pid = 0
    const outcome = await adapter.run(
      request({
        signal: controller.signal,
        onSpawn: (spawned) => {
          pid = spawned
          // Interrupt once the stub is live (it has recorded its call), however long a busy machine takes to start node.
          const wait = setInterval(() => {
            if (stub.calls().length === 0) return
            clearInterval(wait)
            controller.abort(new Error('SIGINT'))
          }, 100)
        }
      })
    )
    expect(outcome).toMatchObject({ status: 'error', aborted: true, chargeAtCap: true })
    expect(pid).toBeGreaterThan(0)
    expect(stub.calls()).toHaveLength(1)
    expect(() => process.kill(pid, 0)).toThrow()
  }, 30_000)

  it('keeps git from reading the global configuration of the developer', async () => {
    const { stub, adapter } = adapterFor({})
    await adapter.run(request())
    const [call] = stub.calls()
    expect(call.env).toMatchObject({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  })

  it('opens the node binary to the sandbox of the run and nothing around it', async () => {
    const { stub, adapter } = adapterFor({})
    await adapter.run(request())
    const [call] = stub.calls()
    const settings = JSON.parse(call.args[call.args.indexOf('--settings') + 1]) as { sandbox: { filesystem: { allowRead: string[]; denyRead: string[] } } }
    expect(settings.sandbox.filesystem.allowRead).toContain(realpathSync(process.execPath))
    expect(settings.sandbox.filesystem.allowRead.filter((path) => path.includes('node_modules'))).toEqual([])
    expect(settings.sandbox.filesystem.denyRead).toContain('/home/developer/.config/gh')
  })

  it('denies every temporary folder to the shell and to the file tools of the run, and keeps the run temporary folder readable', async () => {
    const { stub, adapter } = adapterFor({})
    await adapter.run(request())
    const [call] = stub.calls()
    const settings = JSON.parse(call.args[call.args.indexOf('--settings') + 1]) as {
      permissions: { deny: string[]; additionalDirectories: string[] }
      sandbox: { filesystem: { denyRead: string[] } }
    }
    for (const root of ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', tmpdir()]) {
      expect(settings.sandbox.filesystem.denyRead).toContain(root)
      expect(settings.permissions.deny).toContain(`Read(//${root.replace(/^\/+/, '')}/**)`)
    }
    expect(settings.permissions.additionalDirectories).toEqual([call.env.TMPDIR])
    expect(adapter.deniedRoots?.()).toEqual(expect.arrayContaining(['/private/tmp', tmpdir()]))
  })

  it('redacts a secret out of the transcript it keeps', async () => {
    const { adapter } = adapterFor({ writeFiles: {} })
    const outcome = await adapter.run(request())
    expect(outcome.transcript).not.toContain('oauth-token-secret-value')
    expect(outcome.transcript.split('\n')[0]).toContain('"subtype":"init"')
  })

  it('redacts a token the model printed, by its shape, and says that the transcript held one', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`
    const { adapter } = adapterFor({ say: `I found ${token} in a file` })
    const outcome = await adapter.run(request())
    expect(outcome.transcript).not.toContain(token)
    expect(outcome.transcript).toContain('[REDACTED:github-token]')
    expect(outcome.notes.join('\n')).toContain('token-shaped strings, now redacted: github-token x1')
  })
})

describe('the preflight of the Claude Code adapter', () => {
  let root: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-preflight-')))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const withoutSandbox = (problems: string[]): string[] => problems.filter((problem) => !/sandbox|bubblewrap|bwrap/i.test(problem))

  it('passes a Claude Code that lists every flag of a run and is recent enough', async () => {
    const stub = makeStub(join(root, 'stub'), { version: '2.1.357' })
    const report = await createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] }).preflight()
    expect(withoutSandbox(report.problems)).toEqual([])
    expect(report.cliVersion).toBe('2.1.357')
    expect(report.proofs.join('\n')).toContain('flags of a run is listed')
  })

  it('stops on a Claude Code that is too old', async () => {
    const stub = makeStub(join(root, 'stub'), { version: '2.1.200' })
    const report = await createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] }).preflight()
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('older than 2.1.285')
  })

  it('stops on a Claude Code whose help no longer lists a flag of the run', async () => {
    const stub = makeStub(join(root, 'stub'), { help: RECORDED_HELP.replace('--safe-mode', '--nothing') })
    const report = await createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] }).preflight()
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('--safe-mode')
  })

  it('stops on an administrator policy, which loads whatever the flags say', async () => {
    const stub = makeStub(join(root, 'stub'), {})
    const policy = join(root, 'policy')
    mkdirSync(policy)
    writeFileSync(join(policy, 'managed-settings.json'), '{}')
    const report = await createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [policy] }).preflight()
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('administrator')
  })

  it('stops a token login with no token and names the variables of the shell it does not pass on', async () => {
    const stub = makeStub(join(root, 'stub'), {})
    const missing = await createClaudeAdapter({ claudeBin: stub.bin, auth: 'token', ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] }).preflight()
    expect(missing.problems.join('\n')).toContain('CLAUDE_CODE_OAUTH_TOKEN')
    const noted = await createClaudeAdapter({
      claudeBin: stub.bin,
      ambient: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_EFFORT_LEVEL: 'low' },
      managedSettingsDirectories: []
    }).preflight()
    expect(noted.proofs.join('\n')).toContain('ANTHROPIC_API_KEY is set in your shell and is not passed to a run')
    expect(noted.proofs.join('\n')).toContain('CLAUDE_CODE_EFFORT_LEVEL is set in your shell and is not passed to a run')
  })

  it('refuses a platform whose sandbox Claude Code does not have', async () => {
    const stub = makeStub(join(root, 'stub'), {})
    const report = await createClaudeAdapter({ claudeBin: stub.bin, platform: 'win32', ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] }).preflight()
    expect(report.ok).toBe(false)
    expect(report.problems.join('\n')).toContain('sandbox of Claude Code runs on macOS and Linux')
  })
})
