import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { ModelUsageRow } from './types'

/**
 * Reading the stream of `claude -p --output-format stream-json --verbose` (#934). The first event, `system/init`, is the
 * host's own report of what it loaded (model, tools, MCP servers, plugins, skills, permission mode, credential source).
 * It arrives before the first model request, so a run whose isolation cannot be proven is ended there, before it spends
 * anything. The last event, `result`, carries the cost estimate, the usage per model and the stop reason.
 * Field names: `SDKSystemMessage` and `SDKResultMessage` in the Agent SDK TypeScript reference
 * (https://code.claude.com/docs/en/agent-sdk/typescript), and "Read session metadata" in the headless page
 * (https://code.claude.com/docs/en/headless).
 */

export type StreamMessage = Record<string, unknown> & { type?: string; subtype?: string }

/** Splits a byte stream into the JSON objects of its lines. A line that is not JSON is counted and skipped. */
export class StreamReader {
  private pending = ''
  malformedLines = 0

  push(chunk: Buffer | string): StreamMessage[] {
    this.pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const messages: StreamMessage[] = []
    let newline = this.pending.indexOf('\n')
    while (newline !== -1) {
      const line = this.pending.slice(0, newline).trim()
      this.pending = this.pending.slice(newline + 1)
      if (line) this.parse(line, messages)
      newline = this.pending.indexOf('\n')
    }
    return messages
  }

  end(): StreamMessage[] {
    const messages: StreamMessage[] = []
    const line = this.pending.trim()
    this.pending = ''
    if (line) this.parse(line, messages)
    return messages
  }

  private parse(line: string, into: StreamMessage[]): void {
    try {
      const value: unknown = JSON.parse(line)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) into.push(value as StreamMessage)
      else this.malformedLines += 1
    } catch {
      this.malformedLines += 1
    }
  }
}

export const isInit = (message: StreamMessage): boolean => message.type === 'system' && message.subtype === 'init'

export const isResult = (message: StreamMessage): boolean => message.type === 'result'

/** A hook lifecycle event (`hook_started`, `hook_progress`, `hook_response`): a hook ran, so the tree's configuration loaded. */
export const isHookEvent = (message: StreamMessage): boolean => message.type === 'system' && typeof message.subtype === 'string' && message.subtype.startsWith('hook_')

export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const b = right.split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0)
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return 0
}

export interface InitExpectation {
  /** The run's working directory, as the host must report it. */
  cwd: string
  /** The model id the run asked for. */
  model: string
  /** The built-in tools the run passes to `--tools`. Anything else in the session's tools is a customisation that loaded. */
  tools: readonly string[]
  /** The oldest Claude Code that has every flag and setting the run relies on. */
  minimumVersion: string
  /** The permission mode the report must show. Defaults to `dontAsk`. */
  permissionMode?: 'dontAsk' | 'default'
  /** The environment scrub is on: the host then starts in `default` and says `auto_mode_off_by: "subprocess_env_scrub"`. */
  scrubbed?: boolean
}

/**
 * The plugins that are part of the product: Claude Code lists them in every session, with the path `builtin` and the source `<name>@builtin`,
 * whatever `--safe-mode` and `--setting-sources` say. The list was read on the version below with `npm run bench -- init-report` (it is
 * `tests/bench/fixtures/init-report-2.1.357.json`, redacted). A plugin that is not in it, or that has another path or source, stops the bench:
 * read the new report, then add the name here with the version it was read on.
 */
export const BUILT_IN_PLUGINS = {
  readOnVersion: '2.1.357',
  names: ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring', 'cc-plugin-flag-gate', 'cc-plugin-flag', 'cc-plugin-verbs']
} as const

/** Why a plugin of the report is not accepted, or null when it is a built-in one of the list. */
export function refusePlugin(plugin: unknown): string | null {
  const entry = plugin !== null && typeof plugin === 'object' ? (plugin as { name?: unknown; path?: unknown; source?: unknown }) : {}
  const name = typeof entry.name === 'string' ? entry.name : '?'
  if (entry.path !== 'builtin') return `${name} is not built in (its path is ${JSON.stringify(entry.path)})`
  if (typeof entry.source !== 'string' || !entry.source.endsWith('@builtin') || entry.source !== `${name}@builtin`)
    return `${name} does not come from @builtin (its source is ${JSON.stringify(entry.source)})`
  if (!(BUILT_IN_PLUGINS.names as readonly string[]).includes(name)) return `${name} is built in but not in the list read on Claude Code ${BUILT_IN_PLUGINS.readOnVersion}`
  return null
}

/** The built-in the host keeps whatever `--tools` says ("a list that omits `EndConversation` doesn't remove it"). */
const ALWAYS_PRESENT_TOOLS = ['EndConversation']

/** Credential sources that bill an API key: the bench runs on the subscription login. */
const API_KEY_SOURCES = ['ANTHROPIC_API_KEY', 'apiKeyHelper']

const stripContextSuffix = (model: string): string => model.replace(/\[[^\]]*\]$/, '')

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

/**
 * What the init event must show for the run to go on. Every line of the result is a reason to stop before the first
 * model request: the bench ends the process and records the run as `isolation-failed`.
 */
export function checkInit(init: StreamMessage, expectation: InitExpectation): string[] {
  const problems: string[] = []
  const field = (name: string): unknown => init[name]
  if (typeof field('cwd') !== 'string' || field('cwd') !== expectation.cwd) problems.push(`the session's working directory is ${JSON.stringify(field('cwd'))}, not the workspace ${expectation.cwd}`)
  const mode = expectation.permissionMode ?? 'dontAsk'
  if (field('permissionMode') !== mode) problems.push(`the permission mode is ${JSON.stringify(field('permissionMode'))}, not ${mode}`)
  // The scrub is what moves the host from dontAsk to default: the report must say so, and must not say so when the scrub is off.
  if (expectation.scrubbed && field('auto_mode_off_by') !== 'subprocess_env_scrub')
    problems.push(`the host does not say the scrub is why it starts in default (auto_mode_off_by is ${JSON.stringify(field('auto_mode_off_by'))})`)
  if (!expectation.scrubbed && field('auto_mode_off_by') !== undefined) problems.push(`auto mode is off by ${JSON.stringify(field('auto_mode_off_by'))}, which the run did not ask for`)
  const mcp = field('mcp_servers')
  if (!Array.isArray(mcp)) problems.push('the init event does not list its MCP servers, so none can be shown absent')
  else if (mcp.length > 0) problems.push(`MCP servers loaded: ${mcp.map((server) => (server as { name?: string }).name ?? '?').join(', ')}`)
  const plugins = field('plugins')
  if (!Array.isArray(plugins)) problems.push('the init event does not list its plugins, so none can be shown absent')
  else
    for (const plugin of plugins) {
      const refusal = refusePlugin(plugin)
      if (refusal) problems.push(`plugin not accepted: ${refusal}`)
    }
  if (Array.isArray(field('plugin_errors')) && (field('plugin_errors') as unknown[]).length > 0) problems.push('plugin errors were reported')
  const skills = field('skills')
  if (!Array.isArray(skills)) problems.push('the init event does not list its skills, so none can be shown absent')
  else if (skills.length > 0) problems.push(`skills loaded: ${strings(skills).slice(0, 5).join(', ')}`)
  const tools = field('tools')
  if (!Array.isArray(tools)) problems.push('the init event does not list its tools')
  else {
    const extra = strings(tools).filter((tool) => !expectation.tools.includes(tool) && !ALWAYS_PRESENT_TOOLS.includes(tool))
    if (extra.length > 0) problems.push(`tools beyond the allowed ones: ${extra.join(', ')}`)
  }
  // A settings file that fails validation is "silently ignored" in -p mode: the sandbox being on is what shows the settings were read.
  if (field('sandbox_enabled') !== true)
    problems.push(`the session's sandbox is not enabled (sandbox_enabled is ${JSON.stringify(field('sandbox_enabled'))}): the settings of the run may have been ignored`)
  const model = field('model')
  if (typeof model !== 'string' || stripContextSuffix(model) !== expectation.model) problems.push(`the session's model is ${JSON.stringify(model)}, not ${expectation.model}`)
  const source = field('apiKeySource')
  if (typeof source !== 'string') problems.push('the init event does not name its credential source')
  else if (API_KEY_SOURCES.includes(source)) problems.push(`the run would bill an API key (${source}), not the subscription login`)
  const version = field('claude_code_version')
  if (typeof version !== 'string') problems.push('the init event does not name the Claude Code version')
  else if (compareVersions(version, expectation.minimumVersion) < 0) problems.push(`Claude Code ${version} is older than ${expectation.minimumVersion}, which the isolation flags need`)
  return problems
}

/** The lines of the session report that matter to the isolation, for a person to read. */
export function describeInit(init: Record<string, unknown> | null): string[] {
  if (!init) return ['the host printed no session report']
  const names = (value: unknown): string =>
    Array.isArray(value) ? value.map((item) => (typeof item === 'string' ? item : ((item as { name?: string })?.name ?? '?'))).join(', ') || 'none' : String(value)
  return [
    `Claude Code ${String(init.claude_code_version)}, model ${String(init.model)}, credential source ${String(init.apiKeySource)}`,
    `permission mode: ${String(init.permissionMode)} (auto mode off by: ${String(init.auto_mode_off_by ?? 'n/a')})`,
    `tools: ${names(init.tools)}`,
    `mcp servers: ${names(init.mcp_servers)}; skills: ${names(init.skills)}; slash commands: ${names(init.slash_commands)}`,
    `plugins: ${names(init.plugins)}`,
    `agents: ${names(init.agents)}`,
    `sandbox enabled: ${String(init.sandbox_enabled)}; additional directories: ${names(init.additional_directories)}`,
    `messaging socket: ${String(init.messaging_socket_path ?? 'none')}`
  ]
}

export interface ResultSummary {
  totalCostUsd: number | null
  subtype: string | null
  isError: boolean
  numTurns: number | null
  durationMs: number | null
  apiDurationMs: number | null
  usage: Record<string, ModelUsageRow>
  answeredModels: string[]
  permissionDenials: number
}

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

export function summariseResult(result: StreamMessage): ResultSummary {
  const usage: Record<string, ModelUsageRow> = {}
  const modelUsage = result.modelUsage
  if (modelUsage !== null && typeof modelUsage === 'object') {
    for (const [model, row] of Object.entries(modelUsage as Record<string, Record<string, unknown>>)) {
      usage[model] = {
        input: finite(row.inputTokens) ?? 0,
        output: finite(row.outputTokens) ?? 0,
        cacheRead: finite(row.cacheReadInputTokens) ?? 0,
        cacheWrite: finite(row.cacheCreationInputTokens) ?? 0,
        costUsd: finite(row.costUSD) ?? 0,
        priceBasis: typeof row.costBasis === 'string' ? row.costBasis : 'unreported'
      }
    }
  }
  return {
    totalCostUsd: finite(result.total_cost_usd),
    subtype: typeof result.subtype === 'string' ? result.subtype : null,
    isError: result.is_error === true,
    numTurns: finite(result.num_turns),
    durationMs: finite(result.duration_ms),
    apiDurationMs: finite(result.duration_api_ms),
    usage,
    answeredModels: Object.keys(usage),
    permissionDenials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0
  }
}

/** The tools of the host that write a file. */
export const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] as const

/**
 * The writes the host refused, from the `permission_denials` of a `result` message: `{ tool_name, tool_use_id, tool_input }`, where `tool_input` holds the
 * `file_path` the model asked for. The paths are the ones the model gave (absolute or relative to its working directory); `relativeToWorkspace` makes them
 * the repository's.
 */
export function deniedWritesOf(result: StreamMessage): { tool: string; path: string }[] {
  const denials = result.permission_denials
  if (!Array.isArray(denials)) return []
  const writes: { tool: string; path: string }[] = []
  for (const denial of denials as Record<string, unknown>[]) {
    const tool = typeof denial?.tool_name === 'string' ? denial.tool_name : ''
    if (!(WRITE_TOOLS as readonly string[]).includes(tool)) continue
    const input = (denial.tool_input ?? {}) as Record<string, unknown>
    const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : ''
    if (path) writes.push({ tool, path })
  }
  return writes
}

/**
 * A path the model asked for, as the repository names it, or `null` when it is not a path of THIS workspace. `roots` are the workspace's folder as the host
 * reports it (the real path, and the one the bench knows). There is no fallback by name: the folder of another bench (`.../sf-bench-<other>/work/...`) is not
 * this workspace, and neither is a path with a `..` in it, whatever it would resolve to. A model chooses the paths it asks for, so a path counts only when it
 * is, character for character, under a root, or relative to the working directory (which is the root) and without `..`.
 */
export function relativeToWorkspace(path: string, roots: readonly string[]): string | null {
  if (path.split('/').includes('..') || path.includes('\0')) return null
  if (!path.startsWith('/')) {
    const clean = path.replace(/^(\.\/)+/, '')
    return clean === '' || clean === '.' ? null : clean
  }
  for (const root of roots) {
    if (!root.startsWith('/')) continue
    const prefix = root.endsWith('/') ? root : `${root}/`
    if (path.startsWith(prefix) && path.length > prefix.length) return path.slice(prefix.length)
  }
  return null
}

/**
 * Whether a path of the workspace stays under the real root once the links on its way are followed: the part of it that exists is resolved, and the rest is
 * a name below it. A link inside the workspace that leads out of it is not a file of the workspace. Only a live filesystem can answer: a recorded transcript
 * cannot (its workspace is gone), and is read lexically.
 */
export function staysUnderRoot(realRoot: string, relative: string): boolean {
  let probe = join(realRoot, relative)
  for (;;) {
    try {
      lstatSync(probe)
      break
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return false
      probe = parent
    }
  }
  try {
    const real = realpathSync(probe)
    return real === realRoot || real.startsWith(`${realRoot}/`)
  } catch {
    // A dangling link: where it leads is not known to be inside.
    return false
  }
}

/** The folder the host reports as the working directory of a recorded session: the `cwd` of its `system/init` message. */
export function rootsOfTranscript(transcript: string): string[] {
  const roots = new Set<string>()
  for (const message of messagesOf(transcript)) if (message.type === 'system' && message.subtype === 'init' && typeof message.cwd === 'string') roots.add(message.cwd)
  return [...roots]
}

/** The JSON messages of a recorded stream; a line that is not JSON is skipped. */
function messagesOf(transcript: string): StreamMessage[] {
  const messages: StreamMessage[] = []
  for (const line of transcript.split('\n')) {
    if (!line.trim().startsWith('{')) continue
    try {
      messages.push(JSON.parse(line) as StreamMessage)
    } catch {
      continue
    }
  }
  return messages
}

export interface SessionWrites {
  /** Files of the workspace (repository paths) whose write the host refused. */
  denied: string[]
  /** Files of the workspace whose write the host carried out: a write tool call whose result is not an error. */
  written: string[]
  /** Paths the host refused that are not paths of the workspace (another folder, a `..`, a link out): never a file of the task. */
  outside: string[]
}

export interface WriteReadingOptions {
  /** The workspace folders the bench knows, besides the one the session reports itself. */
  roots?: readonly string[]
  /** A second check of a path that is inside lexically (the filesystem: a link that leads out). Absent for a recorded transcript. */
  confine?: (relative: string) => boolean
}

/**
 * The writes of a session, from its stream: what the host refused (the `permission_denials` of the result) and what it carried out (a write tool call, and
 * the result of that call, which is not an error). The roots are the working directory the session itself reports and the ones the bench knows.
 */
export function writesOfTranscript(transcript: string, options: WriteReadingOptions = {}): SessionWrites {
  const messages = messagesOf(transcript)
  const roots = [...new Set([...(options.roots ?? []), ...rootsOfTranscript(transcript)])]
  const asked = new Map<string, string>()
  const carried = new Set<string>()
  const refused = new Set<string>()
  for (const message of messages) {
    if (message.type === 'result') for (const write of deniedWritesOf(message)) refused.add(write.path)
    const content = (message.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content as Record<string, unknown>[]) {
      if (block.type === 'tool_use' && typeof block.id === 'string' && (WRITE_TOOLS as readonly string[]).includes(String(block.name))) {
        const input = (block.input ?? {}) as Record<string, unknown>
        const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : ''
        if (path) asked.set(block.id, path)
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.is_error !== true) {
        const path = asked.get(block.tool_use_id)
        if (path) carried.add(path)
      }
    }
  }
  const inside = (path: string): string | null => {
    const relative = relativeToWorkspace(path, roots)
    return relative !== null && (options.confine === undefined || options.confine(relative)) ? relative : null
  }
  const writes: SessionWrites = { denied: [], written: [], outside: [] }
  for (const path of refused) {
    const relative = inside(path)
    if (relative === null) writes.outside.push(path)
    else writes.denied.push(relative)
  }
  for (const path of carried) {
    const relative = inside(path)
    if (relative !== null) writes.written.push(relative)
  }
  for (const list of [writes.denied, writes.written, writes.outside]) list.sort()
  return { denied: [...new Set(writes.denied)], written: [...new Set(writes.written)], outside: [...new Set(writes.outside)] }
}

/** The refused writes of a recorded transcript, as repository paths of the workspace it reports. */
export function deniedWritesOfTranscript(transcript: string): string[] {
  return writesOfTranscript(transcript).denied
}

const baseModel = (model: string): string => model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '')

export interface ModelSplit {
  /** The model that answered the main turns: the one that cost the most (the most output tokens when nothing was priced). */
  answering: string | null
  /** The others: Claude Code's own small requests (a title, a summary). Their cost is in the run's total. */
  helpers: string[]
  /** Whether the answering model is the one that was asked for. */
  matches: boolean
}

/**
 * `modelUsage` lists every model the session called, helpers included. A run is judged on the model that carried the
 * conversation, not on every name in the table: a helper request must not stop the bench, a fallback that carries the
 * conversation must.
 */
export function splitModels(usage: Record<string, ModelUsageRow>, requested: string): ModelSplit {
  const rows = Object.entries(usage)
  if (rows.length === 0) return { answering: null, helpers: [], matches: false }
  const weight = (row: ModelUsageRow): number => (row.costUsd > 0 ? row.costUsd : row.output)
  const [answering] = rows.reduce((best, current) => (weight(current[1]) > weight(best[1]) ? current : best))
  return { answering, helpers: rows.map(([model]) => model).filter((model) => model !== answering), matches: baseModel(answering) === requested }
}
