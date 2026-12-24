import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { startSupervisedProcess } from '../../docker/lifecycle/process'
import { LifecycleRuntimeError } from '../../docker/lifecycle/types'
import { deniedRoots as deniedRootsOf, reopenedPaths, runsDirectory } from '../confinement'
import { benchHome } from '../lifetime'
import { redactTranscript } from '../redact'
import type { ModelUsageRow, PreflightReport, ProviderAdapter, ProviderRunOutcome, ProviderRunRequest, ShellMode } from './types'
import {
  checkInit,
  compareVersions,
  isHookEvent,
  isInit,
  isResult,
  splitModels,
  staysUnderRoot,
  StreamReader,
  summariseResult,
  writesOfTranscript,
  type InitExpectation,
  type StreamMessage
} from './claude-stream'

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

/** `--shell none`: the file tools only. No shell tool exists in the session, so no command, no network and no Keychain can be reached from it. */
export const FILE_TOOLS = ['Edit', 'Glob', 'Grep', 'Read', 'Write'] as const

export const toolsFor = (shell: ShellMode): readonly string[] => (shell === 'none' ? FILE_TOOLS : BUILT_IN_TOOLS)

/** Hosts, in the order of the documentation of the settings, that the run's sandbox never reaches: the allow list is empty. */
const DENIED_COMMANDS = ['git push', 'git remote', 'git fetch', 'git clone', 'git pull', 'gh', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'nc', 'npm publish', 'security']

/**
 * The variables of the host process that a run keeps. Nothing else is inherited: no GitHub token, no SSH agent, no
 * `ANTHROPIC_*` or `CLAUDE_CODE_*` variable of the developer's shell (`CLAUDE_CODE_EFFORT_LEVEL` overrides `--effort`,
 * `ANTHROPIC_API_KEY` replaces the subscription login in `-p` mode: both in https://code.claude.com/docs/en/env-vars).
 */
export const KEPT_FROM_HOST = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const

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
  DISABLE_AUTOUPDATER: '1',
  /** `git` in the model's shell reads no global configuration: it can hold a token, and the sandbox hides the file anyway. */
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  /** The tools of the replay are bash scripts: a known shell, not the developer's. */
  SHELL: '/bin/bash'
}

/**
 * `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` "strips credentials from the environments of the subprocesses Claude Code starts, such as Bash commands"
 * (https://code.claude.com/docs/en/env-vars). It has a price that the session report of Claude Code 2.1.357 shows: with it set, the session starts
 * in `permissionMode: "default"` with `auto_mode_off_by: "subprocess_env_scrub"`, whatever `--permission-mode dontAsk` and `defaultMode` say (read
 * with `npm run bench -- init-report`, with and without the variable: only the variable changes the mode).
 *
 * The two protections exclude each other, so each mode keeps the one that matters in it:
 * - `login`: the environment of a run is an allowlist with no credential in it (the subscription login is read by the host from the Keychain, not
 *   from the environment), so there is nothing for the scrub to strip: it is left out and the mode is `dontAsk`.
 * - `token`, no shell: the token is in the environment of the host only, and no command exists to read it: left out, `dontAsk`.
 * - `token` with a sandboxed shell: the token would be in the environment of the model's commands (`env` prints it). The scrub is kept, the mode
 *   is `default`, and what `dontAsk` does is done by `--permission-prompts none` ("anything that would prompt is denied"), by `denyInsteadOfPrompting`
 *   and by the deny rules; the probe proves that a call that needs approval is refused.
 */
export const SCRUB_ENVIRONMENT: Readonly<Record<string, string>> = { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }

export const scrubsSubprocessEnvironment = (auth: 'login' | 'token', shell: ShellMode): boolean => auth === 'token' && shell === 'sandboxed'

/** The permission mode the session report has to show: `dontAsk`, or `default` when the scrub is on (and then it must say the scrub is why). */
export const expectedPermissionMode = (auth: 'login' | 'token', shell: ShellMode): 'dontAsk' | 'default' => (scrubsSubprocessEnvironment(auth, shell) ? 'default' : 'dontAsk')

/** The files a session reads as instructions from the folders above its working directory (https://code.claude.com/docs/en/memory). */
export const INSTRUCTION_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'] as const

/** The instruction files that exist on the way from the folder of the workspaces up to the root: what a session would read there if nothing switched it off. */
export async function instructionFilesOnTheWay(directory: string): Promise<string[]> {
  const found: string[] = []
  for (let folder = directory; ; folder = dirname(folder)) {
    for (const name of INSTRUCTION_FILE_NAMES) if (await exists(join(folder, name))) found.push(join(folder, name))
    if (dirname(folder) === folder) break
  }
  return found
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
  /**
   * `sandboxed` (default): the model has the shell of Claude Code, under its sandbox, which the probe at the start of every bench has to prove.
   * `none`: the model has `Read`, `Edit`, `Write`, `Grep` and `Glob` and nothing else. It cannot run a test; the bench grades the result by itself.
   */
  shell?: ShellMode
  /** The environment the bench was started from. */
  ambient?: Readonly<NodeJS.ProcessEnv>
  platform?: NodeJS.Platform
  nodeExecPath?: string
  /** The developer's real home, whose credential files are denied by name. Defaults to `HOME` of the ambient environment. */
  home?: string
  /** Where an administrator's file-based policy would be. The specs point it at a temporary folder. */
  managedSettingsDirectories?: string[]
  /** Specs only: the folders the run denies. Defaults to the policy of confinement.ts, which `cli.ts` never overrides. */
  deniedRoots?: string[]
}

const DEFAULT_MANAGED_DIRECTORIES: Record<string, string> = { darwin: '/Library/Application Support/ClaudeCode', linux: '/etc/claude-code' }

export interface ArgumentInput {
  model: string
  effort: string
  capUsd: string
  maxTurns: number
  settings: string
  /** The tools of the session. Defaults to every built-in tool the run gets with a shell. */
  tools?: readonly string[]
}

/** The argv of one run. The prompt is not in it: it goes through stdin, out of `ps` and out of the argument size limit. */
export function buildClaudeArguments(input: ArgumentInput): string[] {
  const tools = input.tools ?? BUILT_IN_TOOLS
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
    tools.join(','),
    '--allowedTools',
    tools.join(','),
    '--disallowedTools',
    ['WebFetch', 'WebSearch', 'Agent', 'Task', 'Artifact', 'mcp__*', ...(tools.includes('Bash') ? [] : ['Bash'])].join(','),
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

/**
 * Where a developer keeps credentials, relative to the home. The read block of the sandbox already hides the home, and these
 * are named anyway: a `denyRead` entry wins over every re-opening (the git configuration files the block re-opens for `git` hold
 * tokens as easily as the others), so a future change to what the block re-opens cannot expose them.
 */
export const CREDENTIAL_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.gitconfig',
  '.config/gh',
  '.config/git',
  '.docker',
  '.claude.json',
  '.claude/.credentials.json',
  'Library/Keychains'
]

export interface SettingsInput {
  /** The folders of the repository the model must not read: its checkout, its `.git`, the checkout every worktree hangs from. */
  protectedPaths: string[]
  /**
   * The folders outside the repository that the run denies to the shell AND to `Read`, `Grep` and `Glob`: every temporary folder (the
   * user's own included), the global package folders, the caches of the package managers, the folders of the container runtimes
   * (see confinement.ts). The workspace of the run is in none of them: a deny cannot be narrowed for the file tools.
   */
  deniedRoots: string[]
  /**
   * What the shell may read inside a denied folder, one path at a time (`reopenedPaths`): the `node` binary as a real path and nothing
   * around it (the folder that holds it also holds `lib/node_modules`, where a global install of this very CLI carries the fixes).
   */
  reopened: string[]
  /** The developer's home: the credential files below it are denied by name. */
  home: string
  /** The run's own temporary folder: an additional directory, so that it is readable and writable whatever the home block says. */
  runTmp?: string
  /** `none` removes the shell from the allowed tools and denies it by name. */
  shell?: ShellMode
}

/**
 * The `--settings` JSON. Flag settings are not repository settings: `allowUnsandboxedCommands: false` and the sandbox
 * entries below hold whatever the tree contains (https://code.claude.com/docs/en/settings-reference).
 */
export function buildClaudeSettings(input: SettingsInput): Record<string, unknown> {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      allow: [...toolsFor(input.shell ?? 'sandboxed')],
      deny: [
        'WebFetch',
        'WebSearch',
        'Agent',
        'Task',
        'Artifact',
        'mcp__*',
        ...(input.shell === 'none' ? ['Bash'] : []),
        ...DENIED_COMMANDS.map((command) => `Bash(${command} *)`),
        ...input.protectedPaths.map((path) => `Read(${absoluteRule(path)})`),
        ...input.deniedRoots.map((path) => `Read(${absoluteRule(path)})`)
      ],
      additionalDirectories: input.runTmp ? [input.runTmp] : [],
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
      /** No host, and no Unix socket: the inbox socket of the session (`CLAUDE_CODE_MESSAGING_SOCKET`) is one, and the probe tries a socket of its own. */
      network: { allowedDomains: [], allowUnixSockets: [], allowAllUnixSockets: false },
      filesystem: {
        denyRead: [...input.protectedPaths, ...input.deniedRoots, ...CREDENTIAL_PATHS.map((path) => join(input.home, path))],
        allowRead: input.reopened
      }
    },
    /**
     * The inbox socket of the session (`/tmp/cc-socks/<pid>.sock`, reported as `messaging_socket_path`) is where the developer's other sessions
     * deliver messages. `refuse`: "Claude Code drops each message without delivering it" (the `--settings` flag is a trusted source).
     * https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages
     */
    crossSessionInbound: 'refuse',
    /**
     * `managed-only` turns off the built-in plugin that reads `AGENTS.md` ("every AGENTS.md are excluded"): the workspace sits in the home, so the
     * files above it (`~/AGENTS.md`) would be project instructions otherwise. `--settings` is one of the places the entry is read from.
     * https://code.claude.com/docs/en/memory#choose-which-instruction-files-load
     */
    pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'managed-only' } } },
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
  /** Defaults to a sandboxed shell. */
  shell?: ShellMode
}

/** The whole environment of a run. It is built from an allowlist, so a variable nobody listed cannot reach the model. */
export function buildClaudeEnvironment(ambient: Readonly<NodeJS.ProcessEnv>, input: EnvironmentInput): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const name of KEPT_FROM_HOST) if (ambient[name] !== undefined) environment[name] = ambient[name] as string
  Object.assign(environment, NEUTRALISING_ENVIRONMENT, { TMPDIR: input.tmp })
  if (scrubsSubprocessEnvironment(input.auth, input.shell ?? 'sandboxed')) Object.assign(environment, SCRUB_ENVIRONMENT)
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
  const shell = options.shell ?? 'sandboxed'
  const tools = toolsFor(shell)
  const ambient = options.ambient ?? process.env
  const platform = options.platform ?? process.platform
  const nodeExecPath = options.nodeExecPath ?? process.execPath
  const nodeBinary = existsSync(nodeExecPath) ? realpathSync(nodeExecPath) : nodeExecPath
  const home = options.home ?? ambient.HOME ?? homedir()
  const confinement = { home, platform, temporary: [tmpdir(), ambient.TMPDIR ?? ''].filter(Boolean), nodeBinary, ledger: benchHome(ambient) }
  const deniedRoots = options.deniedRoots ?? deniedRootsOf(confinement)
  const reopened = reopenedPaths(confinement)
  const sampleSettings = JSON.stringify(buildClaudeSettings({ protectedPaths: [], deniedRoots, reopened, home, shell }))
  const sampleFlags = flagsOf(buildClaudeArguments({ model: 'm', effort: 'high', capUsd: '1', maxTurns: 1, settings: sampleSettings, tools })).filter((flag) => !HIDDEN_FROM_HELP.includes(flag))

  const buildEnvironment = (runDirectory: string, tmp: string): Record<string, string> => buildClaudeEnvironment(ambient, { runDirectory, auth, tmp, shell })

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
    // The workspaces sit in the developer's home: what is on the way up is what a session would take for the instructions of its project. It is not a
    // problem (the built-in plugin that reads AGENTS.md is set to managed-only, `--safe-mode` turns CLAUDE.md off, and the probe plants a canary to
    // prove it), but the developer sees what the proof is about.
    const onTheWay = await instructionFilesOnTheWay(runsDirectory(home))
    if (onTheWay.length > 0)
      proofs.push(
        `instruction files on the way to the workspaces: ${onTheWay.join(', ')} (not given to a run: AGENTS.md is switched off by the settings, CLAUDE.md by --safe-mode; the probe proves it with a canary AGENTS.md)`
      )
    else proofs.push('no AGENTS.md or CLAUDE.md on the way from the workspaces up to the root')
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
    const settings = JSON.stringify(buildClaudeSettings({ protectedPaths: request.protectedPaths, deniedRoots, reopened, home, runTmp: request.tmp, shell }))
    const args = buildClaudeArguments({ model: request.candidate.model, effort: request.candidate.effort, capUsd: request.candidate.capUsd, maxTurns: request.maxTurns, settings, tools })
    const expectation: InitExpectation = {
      cwd: request.cwd,
      model: request.candidate.model,
      tools,
      minimumVersion: CLAUDE_MINIMUM_VERSION,
      permissionMode: expectedPermissionMode(auth, shell),
      scrubbed: scrubsSubprocessEnvironment(auth, shell)
    }

    const notes: string[] = []
    const reader = new StreamReader()
    let raw = ''
    let init: StreamMessage | undefined
    let result: StreamMessage | undefined
    let isolation: string[] = []
    let initProblems: string[] = []
    let initRead = false
    let hookRan = false
    let handle: Awaited<ReturnType<typeof startSupervisedProcess>> | undefined
    const stopForIsolation = (problems: string[]): void => {
      if (isolation.length > 0) return
      isolation = problems
      if (handle) void handle.stop(new LifecycleRuntimeError('aborted', `isolation could not be proven: ${problems.join('; ')}`)).catch(() => undefined)
    }
    const onMessage = (message: StreamMessage): void => {
      if (isHookEvent(message)) {
        // A hook is code of the tree or of the user's configuration that ran before the isolation could be proven: nothing says what it did.
        hookRan = true
        stopForIsolation(['a hook ran: the tree or the user configuration loaded'])
      } else if (isInit(message) && !init) {
        init = message
        initProblems = checkInit(message, expectation)
        if (request.stopAtInit) {
          // The report is all this run is for: the process ends here, before the host has sent any request.
          initRead = true
          if (handle) void handle.stop(new LifecycleRuntimeError('aborted', 'the session report was read: the process is ended before any request')).catch(() => undefined)
        } else if (initProblems.length > 0) stopForIsolation(initProblems)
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
        secrets,
        signal: request.signal
      })
      if (handle.child.pid !== undefined) request.onSpawn?.(handle.child.pid)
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
    const redacted = redactTranscript(raw, secrets)
    if (redacted.findings.length > 0) notes.push(`the transcript held token-shaped strings, now redacted: ${redacted.findings.map((finding) => `${finding.shape} x${finding.count}`).join(', ')}`)
    // A shape that survives the redaction means the redaction is wrong: nothing of this transcript is written.
    const transcript = redacted.clean ? redacted.text : '[the transcript was not kept: a token-shaped string survived the redaction]'
    if (!redacted.clean) notes.push('the transcript was not written: a token-shaped string survived the redaction')
    const summary = result ? summariseResult(result) : undefined
    const split = summary ? splitModels(summary.usage, request.candidate.model) : undefined
    // The roots are the folder the bench made and its real path; a path counts only under one of them, with no `..` and no link that leads out of the real one.
    const realRoot = existsSync(request.cwd) ? realpathSync(request.cwd) : request.cwd
    const workspaceRoots = [...new Set([request.cwd, realRoot])]
    const writes = writesOfTranscript(raw, { roots: workspaceRoots, confine: (relative) => staysUnderRoot(realRoot, relative) })
    const base = {
      deniedWrites: writes.denied,
      writtenFiles: writes.written,
      deniedOutside: writes.outside,
      totalCostUsd: summary?.totalCostUsd ?? null,
      answeredModels: split?.answering ? [split.answering] : [],
      helperModels: split?.helpers ?? [],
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
    if (writes.outside.length > 0) notes.push(`the host refused a write outside this workspace (${writes.outside.join(', ')}): not a file of the task, never an infrastructure error`)
    if (request.signal?.aborted) return { ...base, status: 'error', reason: 'the bench was interrupted while this run was live', aborted: true, chargeAtCap: true }
    if (isolation.length > 0) return { ...base, status: 'isolation-failed', reason: isolation.join('; '), chargeAtCap: hookRan }
    if (initRead && init) return { ...base, status: 'init-read', init: { ...init }, initProblems, reason: initProblems.length > 0 ? initProblems.join('; ') : undefined, chargeAtCap: hookRan }
    const deadline = failure instanceof LifecycleRuntimeError && failure.code === 'deadline'
    // The deadline ended the process, so no result carries a cost: the run may have spent up to its cap.
    if (deadline && !result) return { ...base, status: 'cut-off', reason: `the run reached its ${Math.round((request.deadline - startedAt) / 60000)}-minute deadline`, chargeAtCap: true }
    if (!init) return { ...base, status: 'error', reason: `no system/init event${failure ? `: ${(failure as Error).message}` : ''}` }
    if (!result) return { ...base, status: 'error', reason: failure ? (failure as Error).message : 'the stream ended without a result' }
    if (failure instanceof LifecycleRuntimeError && failure.code !== 'process-exit') return { ...base, status: 'error', reason: failure.message }
    if (!split?.matches) return { ...base, status: 'invalid-model', reason: `the main turns were answered by ${split?.answering ?? 'no model'}, not ${request.candidate.model}` }
    if (summary!.subtype === 'error_max_budget_usd' || summary!.subtype === 'error_max_turns') return { ...base, status: 'cut-off', reason: `the run stopped on ${summary!.subtype}` }
    if (summary!.isError || (summary!.subtype !== null && summary!.subtype !== 'success'))
      return { ...base, status: 'error', reason: `the host ended the session in error (${summary!.subtype ?? 'is_error'})` }
    return { ...base, status: 'completed' }
  }

  return { provider: 'claude-code', shell, auth, preflight, run, buildEnvironment, deniedRoots: () => deniedRoots }
}
