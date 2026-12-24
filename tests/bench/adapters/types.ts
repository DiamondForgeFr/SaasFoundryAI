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
  /** Aborting it ends the model's whole process group at once: the bench was interrupted. */
  signal?: AbortSignal
  /** Called with the pid of the model's process as soon as it exists, so the lifetime ledger can end it if the bench itself dies. */
  onSpawn?: (pid: number) => void
  /**
   * Read the session report and end the process there, before any model request (`init-report`): the outcome is `init-read` and carries
   * the report. It is how the bench looks at what a real session loads without asking it anything.
   */
  stopAtInit?: boolean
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

/** `cut-off`: the run reached its deadline, its cost cap or its turn limit. A failed attempt, not an error of the host. */
export type ProviderRunStatus = 'completed' | 'cut-off' | 'isolation-failed' | 'invalid-model' | 'error' | 'init-read'

export interface ProviderRunOutcome {
  status: ProviderRunStatus
  reason?: string
  /** `init-read` only: the session report the host printed before any request. */
  init?: Record<string, unknown>
  /** `init-read` only: what `checkInit` finds wrong in it (empty when the session is as the bench needs it). */
  initProblems?: string[]
  /** The host's own estimate for the run (`total_cost_usd`), null when it reported none. */
  totalCostUsd: number | null
  /** The model that answered the main turns. A helper model never appears here. */
  answeredModels: string[]
  /** Other models of the usage table: the host's own small requests. Their cost is in the total. */
  helperModels: string[]
  /** The run may have spent up to its cap although the host reported nothing (a hook ran, the session was cut): the runner charges the cap. */
  chargeAtCap?: boolean
  /** The run was ended because the bench itself was interrupted. */
  aborted?: boolean
  /**
   * The files of the workspace whose write (Edit, Write...) the host refused in this session, as repository paths. A path counts only when it is under the
   * real root of the workspace, with no `..` and no link that leads out; the others are in `deniedOutside`. The runner decides which of them the task needs.
   */
  deniedWrites?: string[]
  /** The files of the workspace the session wrote with success (a write tool call whose result is not an error). */
  writtenFiles?: string[]
  /** Paths the host refused that are not paths of the workspace (another folder, a `..`): never a file of the task. */
  deniedOutside?: string[]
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

/** Whether the model of a run gets a shell. `none`: the file tools only, and the bench grades the result itself. */
export type ShellMode = 'sandboxed' | 'none'

export interface ProviderAdapter {
  readonly provider: string
  /** What the model of a run gets: a sandboxed shell (default), or no shell at all. The probe, the prompt and the report follow it. */
  readonly shell?: ShellMode
  /** How the runs sign in: the developer's login (`login`, the default) or a token of a private HOME (`token`). */
  readonly auth?: 'login' | 'token'
  /** Free checks only: no model call. */
  preflight(): Promise<PreflightReport>
  run(request: ProviderRunRequest): Promise<ProviderRunOutcome>
  /**
   * The folders the adapter's runs are not allowed to read (temporary folders, global package folders, caches): the leak scan looks only
   * at what stays readable, and the runner refuses a workspace made inside one of them.
   */
  deniedRoots?(): readonly string[]
}
