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
  if (field('permissionMode') !== 'dontAsk') problems.push(`the permission mode is ${JSON.stringify(field('permissionMode'))}, not dontAsk`)
  const mcp = field('mcp_servers')
  if (!Array.isArray(mcp)) problems.push('the init event does not list its MCP servers, so none can be shown absent')
  else if (mcp.length > 0) problems.push(`MCP servers loaded: ${mcp.map((server) => (server as { name?: string }).name ?? '?').join(', ')}`)
  const plugins = field('plugins')
  if (!Array.isArray(plugins)) problems.push('the init event does not list its plugins, so none can be shown absent')
  else if (plugins.length > 0) problems.push(`plugins loaded: ${plugins.map((plugin) => (plugin as { name?: string }).name ?? '?').join(', ')}`)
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
