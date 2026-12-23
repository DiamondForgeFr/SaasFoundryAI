import type { Candidate } from '../types'

/**
 * What the runner needs from a coding-agent provider (#934). The Claude adapter is the only one today; a Codex adapter
 * (tokens times a price, since `codex exec` reports no cost) implements the same two methods.
 */

export interface PreflightReport {
  ok: boolean
  /** Every refusal: the bench does not start while one stands. */
  problems: string[]
  /** What was checked and held, for the bench's header. */
  proofs: string[]
  cliVersion: string | null
}

export interface ProviderRunRequest {
  candidate: Candidate
  /** The model's working directory: the exported workspace. */
  cwd: string
  /** A private temporary directory for the run. */
  tmp: string
  prompt: string
  maxTurns: number
  /** Absolute time in milliseconds after which the whole process group is ended. */
  deadline: number
  /** The folders that hold the repository's history, which the model must not read. */
  protectedPaths: string[]
}

export interface ModelUsageRow {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  /** The host's label for the price table behind `costUsd`. */
  priceBasis: string
}

export type ProviderRunStatus = 'completed' | 'isolation-failed' | 'invalid-model' | 'error'

export interface ProviderRunOutcome {
  status: ProviderRunStatus
  reason?: string
  /** The host's own estimate for the run (`total_cost_usd`), null when it reported none. */
  totalCostUsd: number | null
  answeredModels: string[]
  usage: Record<string, ModelUsageRow>
  wallClockMs: number
  apiDurationMs: number | null
  numTurns: number | null
  subtype: string | null
  isError: boolean
  cliVersion: string | null
  apiKeySource: string | null
  /** The transcript, redacted line by line, as the host streamed it. */
  transcript: string
  notes: string[]
}

export interface ProviderAdapter {
  readonly provider: string
  /** Free checks only: no model call. */
  preflight(): Promise<PreflightReport>
  run(request: ProviderRunRequest): Promise<ProviderRunOutcome>
}
