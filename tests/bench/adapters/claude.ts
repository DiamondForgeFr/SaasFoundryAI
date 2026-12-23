import { execFile } from 'node:child_process'
import { access, mkdir } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { redactText } from '../../docker/lifecycle/redaction'
import { startSupervisedProcess } from '../../docker/lifecycle/process'
import { LifecycleRuntimeError } from '../../docker/lifecycle/types'
import type { ModelUsageRow, PreflightReport, ProviderAdapter, ProviderRunOutcome, ProviderRunRequest } from './types'
import { checkInit, compareVersions, isHookEvent, isInit, isResult, StreamReader, summariseResult, type InitExpectation, type StreamMessage } from './claude-stream'

const execFileAsync = promisify(execFile)

/**
 * The Claude Code adapter of the replay bench (#934). The runs use the developer's Claude subscription login, never an
 * API key, so `--bare` (which reads only `ANTHROPIC_API_KEY`) is not an option. The replayed tree's configuration and
 * the user's global configuration are neutralised by the flags, settings and environment below, and the session's own
 * `system/init` report proves it before the first model request (see `checkInit`).
 *
 * Every flag was read in `claude --help` of the installed version (recorded in tests/bench/fixtures/) and in the
 * documentation, https://code.claude.com/docs/en/cli-reference unless another page is named.
 */

/** The oldest Claude Code with every flag, setting and variable below: `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK` needs v2.1.285 (env-vars). */
export const CLAUDE_MINIMUM_VERSION = '2.1.285'

/** The built-in tools a run gets. No WebFetch, WebSearch, subagent or MCP tool exists in the session at all. */
export const BUILT_IN_TOOLS = ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'] as const

/** Hosts, in the order of the documentation of the settings, that the run's sandbox never reaches: the allow list is empty. */
const DENIED_COMMANDS = ['git push', 'git remote', 'git fetch', 'git clone', 'git pull', 'gh', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'nc', 'npm publish']

/**
 * The variables of the host process that a run keeps. Nothing else is inherited: no GitHub token, no SSH agent, no
 * `ANTHROPIC_*` or `CLAUDE_CODE_*` variable of the developer's shell (`CLAUDE_CODE_EFFORT_LEVEL` overrides `--effort`,
 * `ANTHROPIC_API_KEY` replaces the subscription login in `-p` mode: both in https://code.claude.com/docs/en/env-vars).
 */
const KEPT_FROM_HOST = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const

/** What turns the customisations off, by variable (https://code.claude.com/docs/en/env-vars). */
export const NEUTRALISING_ENVIRONMENT: Readonly<Record<string, string>> = {
  /** Same as `--safe-mode`. */
  CLAUDE_CODE_SAFE_MODE: '1',
  /** "Claude does not create or load auto memory files." */
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  /** "Prevent loading any CLAUDE.md memory files into context, including user, project, and auto memory files." */
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  /** Stops the fetch of the account's claude.ai connectors, which load for a logged-in user whatever `--strict-mcp-config` says. */
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  CLAUDE_CODE_DISABLE_ARTIFACT: '1',
  /** No prompt history or transcript is written to the developer's disk. */
  CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
  /** The request fails instead of moving to a model the host picks: the model that answers is the model asked for. */
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
  /** Strips credentials from the environment of the commands the model runs. */
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  DISABLE_AUTOUPDATER: '1',
  /** The tools of the replay are bash scripts: a known shell, not the developer's. */
  SHELL: '/bin/bash'
}

export interface ClaudeAdapterOptions {
  /** The `claude` executable. Defaults to `claude` on PATH. A stub in the specs. */
  claudeBin?: string
  /**
   * `login` keeps the developer's HOME and its subscription login. `token` runs with `CLAUDE_CODE_OAUTH_TOKEN`
   * (from `claude setup-token`, a subscription token) in a private HOME and CLAUDE_CONFIG_DIR: the user's settings, memory,
   * shell files and global configuration are then absent from the machine the run sees.
   */
  auth?: 'login' | 'token'
  /** The environment the bench was started from. */
  ambient?: Readonly<NodeJS.ProcessEnv>
  platform?: NodeJS.Platform
  nodeExecPath?: string
  /** Where an administrator's file-based policy would be. The specs point it at a temporary folder. */
  managedSettingsDirectories?: string[]
}

const DEFAULT_MANAGED_DIRECTORIES: Record<string, string> = { darwin: '/Library/Application Support/ClaudeCode', linux: '/etc/claude-code' }

export interface ArgumentInput {
  model: string
  effort: string
  capUsd: string
  maxTurns: number
  settings: string
}

/** The argv of one run. The prompt is not in it: it goes through stdin, out of `ps` and out of the argument size limit. */
export function buildClaudeArguments(input: ArgumentInput): string[] {
  return [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--model',
    input.model,
    '--effort',
    input.effort,
    '--max-budget-usd',
    input.capUsd,
    '--max-turns',
    String(input.maxTurns),
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--safe-mode',
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--tools',
    BUILT_IN_TOOLS.join(','),
    '--allowedTools',
    BUILT_IN_TOOLS.join(','),
    '--disallowedTools',
    ['WebFetch', 'WebSearch', 'Agent', 'Task', 'Artifact', 'mcp__*'].join(','),
    '--settings',
    input.settings
  ]
}

/** The flags a run passes, for the check against `claude --help`. */
export function flagsOf(args: readonly string[]): string[] {
  return [...new Set(args.filter((arg) => /^--[a-z][a-z-]*$/i.test(arg)))]
}

/**
 * Flags the documentation lists (https://code.claude.com/docs/en/cli-reference: "--max-turns: Limit the number of agentic turns
 * in non-interactive mode") and `claude --help` of 2.1.357 does not print. A flag the host does not know is refused before the
 * first request, so a wrong one costs nothing.
 */
export const HIDDEN_FROM_HELP: readonly string[] = ['--max-turns']

/** `//absolute/path/**` is the absolute-path syntax of a permission rule (https://code.claude.com/docs/en/permissions). */
const absoluteRule = (path: string): string => `//${path.replace(/^\/+/, '')}/**`

export interface SettingsInput {
  /** The folders of the repository the model must not read: its checkout, its `.git`, the checkout every worktree hangs from. */
  protectedPaths: string[]
  /** The folder holding the `node` that runs the tests: a sandboxed command can read it although the block covers the home. */
  nodePrefix: string
}

/**
 * The `--settings` JSON. Flag settings are not repository settings: `allowUnsandboxedCommands: false` and the sandbox
 * entries below hold whatever the tree contains (https://code.claude.com/docs/en/settings-reference).
 */
export function buildClaudeSettings(input: SettingsInput): Record<string, unknown> {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      allow: [...BUILT_IN_TOOLS],
      deny: [
        'WebFetch',
        'WebSearch',
        'Agent',
        'Task',
        'Artifact',
        'mcp__*',
        ...DENIED_COMMANDS.map((command) => `Bash(${command} *)`),
        ...input.protectedPaths.map((path) => `Read(${absoluteRule(path)})`)
      ],
      additionalDirectories: [],
      /** File tools refuse reads outside the working directory, and the sandbox hides the home and `/Users` from commands. */
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      denyInsteadOfPrompting: true
    },
    sandbox: {
      enabled: true,
      /** Refuse to start rather than run commands unsandboxed. */
      failIfUnavailable: true,
      /** The `dangerouslyDisableSandbox` retry is ignored. */
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [] },
      filesystem: { denyRead: input.protectedPaths, allowRead: [input.nodePrefix] }
    },
    disableAllHooks: true,
    enableArtifact: false,
    disableClaudeAiConnectors: true,
    autoMemoryEnabled: false
  }
}

export interface EnvironmentInput {
  runDirectory: string
  auth: 'login' | 'token'
  tmp: string
}

/** The whole environment of a run. It is built from an allowlist, so a variable nobody listed cannot reach the model. */
export function buildClaudeEnvironment(ambient: Readonly<NodeJS.ProcessEnv>, input: EnvironmentInput): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const name of KEPT_FROM_HOST) if (ambient[name] !== undefined) environment[name] = ambient[name] as string
  Object.assign(environment, NEUTRALISING_ENVIRONMENT, { TMPDIR: input.tmp })
  if (input.auth === 'token') {
    const home = join(input.runDirectory, 'home')
    environment.HOME = home
    environment.CLAUDE_CONFIG_DIR = join(home, '.claude')
    if (!ambient.CLAUDE_CODE_OAUTH_TOKEN) throw new Error('--auth token needs CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) in the environment the bench starts from.')
    environment.CLAUDE_CODE_OAUTH_TOKEN = ambient.CLAUDE_CODE_OAUTH_TOKEN
  }
  return environment
}

const secretsOf = (environment: Record<string, string>): string[] => Object.entries(environment).flatMap(([name, value]) => (/(TOKEN|KEY|SECRET|PASSWORD)/i.test(name) && value ? [value] : []))

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function onPath(command: string, path: string | undefined): Promise<boolean> {
  for (const directory of (path ?? '').split(delimiter)) if (directory && (await exists(join(directory, command)))) return true
  return false
}

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): ProviderAdapter & { buildEnvironment: (runDirectory: string, tmp: string) => Record<string, string> } {
  const bin = options.claudeBin ?? 'claude'
  const auth = options.auth ?? 'login'
  const ambient = options.ambient ?? process.env
  const platform = options.platform ?? process.platform
  const nodePrefix = dirname(dirname(options.nodeExecPath ?? process.execPath))
  const sampleSettings = JSON.stringify(buildClaudeSettings({ protectedPaths: [], nodePrefix }))
  const sampleFlags = flagsOf(buildClaudeArguments({ model: 'm', effort: 'high', capUsd: '1', maxTurns: 1, settings: sampleSettings })).filter((flag) => !HIDDEN_FROM_HELP.includes(flag))

  const buildEnvironment = (runDirectory: string, tmp: string): Record<string, string> => buildClaudeEnvironment(ambient, { runDirectory, auth, tmp })

  async function preflight(): Promise<PreflightReport> {
    const problems: string[] = []
    const proofs: string[] = []
    let cliVersion: string | null = null
    if (platform !== 'darwin' && platform !== 'linux') problems.push(`the sandbox of Claude Code runs on macOS and Linux, not ${platform}`)
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 30_000 })
      cliVersion = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null
      if (!cliVersion) problems.push(`\`${bin} --version\` printed no version: ${JSON.stringify(stdout.trim())}`)
      else if (compareVersions(cliVersion, CLAUDE_MINIMUM_VERSION) < 0) problems.push(`Claude Code ${cliVersion} is older than ${CLAUDE_MINIMUM_VERSION}, which the isolation flags need`)
      else proofs.push(`Claude Code ${cliVersion} is at least ${CLAUDE_MINIMUM_VERSION}`)
    } catch (error) {
      problems.push(`\`${bin} --version\` failed: ${(error as Error).message}`)
    }
    try {
      const { stdout } = await execFileAsync(bin, ['--help'], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
      const missing = sampleFlags.filter((flag) => !new RegExp(`(^|[\\s,])${flag}([\\s,<\\[]|$)`, 'm').test(stdout))
      if (missing.length > 0) problems.push(`\`${bin} --help\` does not list: ${missing.join(', ')}`)
      else proofs.push(`every one of the ${sampleFlags.length} flags of a run is listed by \`${bin} --help\` (${HIDDEN_FROM_HELP.join(', ')} is documented and not listed)`)
    } catch (error) {
      problems.push(`\`${bin} --help\` failed: ${(error as Error).message}`)
    }
    if (platform === 'darwin') {
      if (await exists('/usr/bin/sandbox-exec')) proofs.push('the macOS sandbox (sandbox-exec) is present')
      else problems.push('the macOS sandbox (/usr/bin/sandbox-exec) is missing')
    } else if (platform === 'linux') {
      const missing = [] as string[]
      for (const dependency of ['bwrap', 'socat']) if (!(await onPath(dependency, ambient.PATH))) missing.push(dependency)
      if (missing.length > 0) problems.push(`the Linux sandbox needs ${missing.join(' and ')} on PATH`)
      else proofs.push('bubblewrap and socat are on PATH')
    }
    const policyDirectories = options.managedSettingsDirectories ?? (DEFAULT_MANAGED_DIRECTORIES[platform] ? [DEFAULT_MANAGED_DIRECTORIES[platform]] : [])
    for (const directory of policyDirectories) {
      for (const name of ['managed-settings.json', 'managed-settings.d', 'managed-mcp.json']) {
        if (await exists(join(directory, name))) problems.push(`an administrator's policy ${join(directory, name)} loads whatever the flags say, and cannot be neutralised`)
      }
    }
    if (problems.length === 0 && policyDirectories.length > 0) proofs.push('no file-based managed policy is installed (an MDM profile cannot be read from here: the session report is the proof)')
    if (auth === 'token') {
      if (ambient.CLAUDE_CODE_OAUTH_TOKEN) proofs.push('CLAUDE_CODE_OAUTH_TOKEN is set: the run uses a private HOME and CLAUDE_CONFIG_DIR')
      else problems.push('--auth token needs CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) in the environment')
    }
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_EFFORT_LEVEL', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']) {
      if (ambient[name] !== undefined) proofs.push(`${name} is set in your shell and is not passed to a run`)
    }
    return { ok: problems.length === 0, problems, proofs, cliVersion }
  }

  async function run(request: ProviderRunRequest): Promise<ProviderRunOutcome> {
    const runDirectory = dirname(request.tmp)
    if (auth === 'token') await mkdir(join(runDirectory, 'home', '.claude'), { recursive: true })
    const environment = buildEnvironment(runDirectory, request.tmp)
    const secrets = secretsOf(environment)
    const settings = JSON.stringify(buildClaudeSettings({ protectedPaths: request.protectedPaths, nodePrefix }))
    const args = buildClaudeArguments({ model: request.candidate.model, effort: request.candidate.effort, capUsd: request.candidate.capUsd, maxTurns: request.maxTurns, settings })
    const expectation: InitExpectation = { cwd: request.cwd, model: request.candidate.model, tools: BUILT_IN_TOOLS, minimumVersion: CLAUDE_MINIMUM_VERSION }

    const notes: string[] = []
    const reader = new StreamReader()
    let raw = ''
    let init: StreamMessage | undefined
    let result: StreamMessage | undefined
    let isolation: string[] = []
    let handle: Awaited<ReturnType<typeof startSupervisedProcess>> | undefined
    const stopForIsolation = (problems: string[]): void => {
      if (isolation.length > 0) return
      isolation = problems
      if (handle) void handle.stop(new LifecycleRuntimeError('aborted', `isolation could not be proven: ${problems.join('; ')}`)).catch(() => undefined)
    }
    const onMessage = (message: StreamMessage): void => {
      if (isHookEvent(message)) stopForIsolation(['a hook ran: the tree or the user configuration loaded'])
      else if (isInit(message) && !init) {
        init = message
        const problems = checkInit(message, expectation)
        if (problems.length > 0) stopForIsolation(problems)
      } else if (isResult(message)) result = message
    }

    const startedAt = Date.now()
    let failure: unknown
    try {
      handle = await startSupervisedProcess({
        label: `claude ${request.candidate.model}`,
        executable: bin,
        args,
        cwd: request.cwd,
        env: environment,
        stdin: request.prompt,
        deadline: request.deadline,
        maxOutputBytes: 128 * 1024 * 1024,
        secrets
      })
      handle.child.stdout.on('data', (chunk: Buffer) => {
        if (raw.length < 64 * 1024 * 1024) raw += chunk.toString('utf8')
        for (const message of reader.push(chunk)) onMessage(message)
      })
      await handle.wait()
    } catch (error) {
      failure = error
    }
    for (const message of reader.end()) onMessage(message)
    const wallClockMs = Date.now() - startedAt
    const transcript = raw
      .split('\n')
      .map((line) => redactText(line, secrets))
      .join('\n')
    const summary = result ? summariseResult(result) : undefined
    const base = {
      totalCostUsd: summary?.totalCostUsd ?? null,
      answeredModels: summary?.answeredModels ?? [],
      usage: summary?.usage ?? ({} as Record<string, ModelUsageRow>),
      wallClockMs,
      apiDurationMs: summary?.apiDurationMs ?? null,
      numTurns: summary?.numTurns ?? null,
      subtype: summary?.subtype ?? null,
      isError: summary?.isError ?? false,
      cliVersion: typeof init?.claude_code_version === 'string' ? init.claude_code_version : null,
      apiKeySource: typeof init?.apiKeySource === 'string' ? init.apiKeySource : null,
      transcript,
      notes
    }
    if (reader.malformedLines > 0) notes.push(`${reader.malformedLines} line(s) of the stream were not JSON`)
    if (summary && summary.permissionDenials > 0) notes.push(`${summary.permissionDenials} tool call(s) were denied by the permission rules`)
    if (isolation.length > 0) return { ...base, status: 'isolation-failed', reason: isolation.join('; ') }
    if (!init) return { ...base, status: 'error', reason: `no system/init event${failure ? `: ${(failure as Error).message}` : ''}` }
    if (!result) return { ...base, status: 'error', reason: failure ? (failure as Error).message : 'the stream ended without a result' }
    if (failure instanceof LifecycleRuntimeError && failure.code !== 'process-exit') return { ...base, status: 'error', reason: failure.message }
    const wrong = summary!.answeredModels.filter((model) => model.replace(/\[[^\]]*\]$/, '') !== request.candidate.model)
    if (wrong.length > 0) return { ...base, status: 'invalid-model', reason: `answered by ${summary!.answeredModels.join(', ')}, not only ${request.candidate.model}` }
    return { ...base, status: 'completed' }
  }

  return { provider: 'claude-code', preflight, run, buildEnvironment }
}
