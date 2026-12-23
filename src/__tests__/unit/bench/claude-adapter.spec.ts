import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BUILT_IN_TOOLS,
  buildClaudeArguments,
  buildClaudeEnvironment,
  buildClaudeSettings,
  CLAUDE_MINIMUM_VERSION,
  createClaudeAdapter,
  flagsOf,
  HIDDEN_FROM_HELP,
  NEUTRALISING_ENVIRONMENT
} from '../../../../tests/bench/adapters/claude'
import { checkInit, compareVersions, StreamReader, summariseResult } from '../../../../tests/bench/adapters/claude-stream'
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
  const settings = buildClaudeSettings({ protectedPaths: ['/Users/dev/repo', '/Users/dev/repo/.git'], nodePrefix: '/Users/dev/.nvm/versions/node/v22' }) as {
    permissions: { deny: string[]; defaultMode: string; blockReadsOutsideWorkingDirectories: boolean; blockWritesOutsideWorkingDirectories: boolean; denyInsteadOfPrompting: boolean }
    sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; network: { allowedDomains: string[] }; filesystem: { denyRead: string[]; allowRead: string[] } }
    disableAllHooks: boolean
    autoMemoryEnabled: boolean
  }

  it('runs commands in the OS sandbox or not at all, with no network host allowed', () => {
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } })
  })

  it('hides the checkout of the repository, its git directory and the worktrees it hangs from', () => {
    expect(settings.sandbox.filesystem.denyRead).toEqual(['/Users/dev/repo', '/Users/dev/repo/.git'])
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(//Users/dev/repo/**)', 'Read(//Users/dev/repo/.git/**)']))
    expect(settings.sandbox.filesystem.allowRead).toEqual(['/Users/dev/.nvm/versions/node/v22'])
  })

  it('refuses reads and writes outside the workspace and never prompts', () => {
    expect(settings.permissions).toMatchObject({ defaultMode: 'dontAsk', blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, denyInsteadOfPrompting: true })
  })

  it('denies publishing and fetching commands as defence in depth', () => {
    for (const command of ['git push', 'git remote', 'git fetch', 'gh', 'curl', 'wget', 'ssh', 'npm publish']) expect(settings.permissions.deny).toContain(`Bash(${command} *)`)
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
    ['a plugin', { plugins: [{ name: 'obsidian-vault' }] }, 'plugins loaded: obsidian-vault'],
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

  it('reads the cost, the answering model and the turns from the result', async () => {
    const { adapter } = adapterFor({ cost: 0.42, turns: 9 })
    const outcome = await adapter.run(request())
    expect(outcome).toMatchObject({ status: 'completed', totalCostUsd: 0.42, answeredModels: ['claude-sonnet-5-6'], numTurns: 9, cliVersion: '2.1.357', apiKeySource: 'none' })
    expect(outcome.usage['claude-sonnet-5-6'].priceBasis).toBe('list')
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

  it('ends a run at its deadline and records it as an error, the cost unknown', async () => {
    const { adapter } = adapterFor({ hang: true })
    const outcome = await adapter.run(request({ deadline: Date.now() + 1500 }))
    expect(outcome.status).toBe('error')
    expect(outcome.totalCostUsd).toBeNull()
  }, 30_000)

  it('redacts a secret out of the transcript it keeps', async () => {
    const { adapter } = adapterFor({ writeFiles: {} })
    const outcome = await adapter.run(request())
    expect(outcome.transcript).not.toContain('oauth-token-secret-value')
    expect(outcome.transcript.split('\n')[0]).toContain('"subtype":"init"')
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
