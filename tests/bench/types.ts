/**
 * Shapes shared by the replay bench (#934). The bench is a maintainer tool: it lives under tests/, is run with
 * `npm run bench` and is never shipped in the npm package.
 */

/** The routing kinds the corpus covers: `multi-file-feature` is what the grid sends to its build tier, `bug-fix` to its fix tier, `scoped-edit` to its edit tier. */
export type TaskKind = 'scoped-edit' | 'bug-fix' | 'multi-file-feature'

export type JestProject = 'unit' | 'integration' | 'e2e'

export interface TaskTest {
  project: JestProject
  /** Path of the spec file, relative to the repository root. */
  file: string
  /** A jest `--testNamePattern` regular expression: the tests of the file that grade the task. */
  namePattern?: string
  /** Fewer executed tests than this is a fail: a spec that runs no test proves nothing. */
  minExecuted: number
}

export interface TaskVerification {
  date: string
  node: string
  /** The graded tests ran under the OS sandbox profile of `sandbox.ts`, the one the grading of a real run uses. A ticket that cannot be graded inside it leaves the corpus. */
  sandboxed?: boolean
  /** The graded tests at the pre-fix commit, with the fix's test files copied in: they must fail. */
  before: { executed: number; failed: number }
  /** The graded tests at the fix commit: they must pass. */
  after: { executed: number; failed: number }
}

export interface BenchTask {
  ticket: number
  title: string
  kind: TaskKind
  /** Full commit ids. The model works at `preFix`; `fix` is read only to copy the tests at grading. */
  preFix: string
  fix: string
  /** The ticket text the model is given (cleaned of tool footers and bulky dumps). */
  issue: string
  /** Strings the graded tests assert verbatim. Each one must appear in `issue` or in `notes`. */
  pinned: string[]
  /** What the maintainer adds to the ticket text so that a test which pins a message is fair. */
  notes: string[]
  tests: TaskTest[]
  /** Files copied from `fix` into the workspace at grading, whole: the spec files and the helpers they need. */
  fixFiles: string[]
  /** Globs of the files the model may change. Spec files under `src/__tests__/` are always allowed. */
  inScope: string[]
  /**
   * The files the real fix changed that the scope allows, a graded spec and a mirror apart (`neededFiles` of `protected.ts`, checked against the history of the
   * repository by a spec): the only files whose refusal by the host can make a run `edit-refused`. A scope is a glob, and a glob names paths the model invents
   * (`src/commands/.vscode/x.json`); this names the files of the task. Absent: no refusal counts, and nothing is ever set aside for one.
   */
  needed?: string[]
  /** Groups of files that are byte-identical copies at `preFix`: a change to one is carried to the others at grading. */
  mirrors: string[][]
  /**
   * The graded tests connect to a server they start themselves on the loopback interface. Their grading then allows loopback
   * and nothing else of the network. Absent for a task whose tests need no connection, which is every task of the corpus today.
   */
  needsLoopback?: boolean
  /**
   * Which prompt this task has, from 1 (absent). A change to what the model is told about the task (its notes, the files it may change) raises it, and a run
   * of an older prompt is then never merged with a run of the new one (`merge.ts`): the two measured different questions. Ledgers written before the
   * ledger recorded a digest of the prompt (`LedgerRecord.promptDigest`) are all revision 1.
   */
  promptRevision?: number
  verification?: TaskVerification
}

export interface Candidate {
  provider: string
  model: string
  effort: string
  /** The run's own cost cap, in USD, as a decimal string. */
  capUsd: string
}

export const candidateId = (candidate: Pick<Candidate, 'provider' | 'model' | 'effort'>): string => `${candidate.provider}/${candidate.model}/${candidate.effort}`

export type CheckVerdict = 'pass' | 'fail' | 'skipped'

export interface GradeResult {
  /** The task is passed when every required check passes. */
  passed: boolean
  checks: {
    tests: CheckVerdict
    scope: CheckVerdict
    mirrors: CheckVerdict
    typecheck: CheckVerdict
    /** Advisory: recorded, never required. */
    lint: CheckVerdict
  }
  executed: number
  failedTests: number
  changedFiles: string[]
  outOfScope: string[]
  /** Changes the grader refused to carry: a link, a file that is not a regular one, one too large. */
  rejected: string[]
  /** Everything else the model changed and the grading did not use: its own specs, build artefacts. Listed, never run. */
  notCarried: string[]
  notes: string[]
  /**
   * Why a person should read this run before trusting it: a verdict that disagrees with jest's own summary or exit code (a
   * failure), a process that outlived a command, or a diff that adds an inspector, an exit, a child process or a write (a pass
   * that stays a pass until it is read). Empty when nothing was flagged.
   */
  suspect?: string[]
  /**
   * What the model changed, as a unified diff against the baseline, limited in size. Every pass is read by hand before it is trusted (no check
   * inside one node process is complete, see `recheck.ts`), and the report prints this diff for each one.
   */
  diff?: string
}

export type RunStatus =
  /** The model ran and its result was graded. */
  | 'graded'
  /** The answering model is not the one asked for (fallback, alias): the row is kept, never counted. */
  | 'invalid-model'
  /** Isolation could not be proven: nothing was graded and the bench stopped. */
  | 'isolation-failed'
  /**
   * The run reached its wall-clock deadline, its cost cap or its turn limit. It is a FAILED ATTEMPT of the candidate, with its
   * cost: it stays in every denominator and in the cost per passed task. It is not graded.
   */
  | 'cut-off'
  /** An infrastructure error (no session, no result, a crash): its cost counts, the task is left out of the candidate's rate and the report counts it. */
  | 'error'
  /**
   * The host refused an edit of a file the task needs (a protected path, for instance): the run measured the session, not the model. An infrastructure
   * error, so its cost counts, it is left out of the rates and the report names it, and the bench stops at the first one, because the next run of the
   * task would be refused the same way. Nothing of it is graded.
   */
  | 'edit-refused'
  /** The bench itself was interrupted (a signal, an uncaught error) while this run was live: charged at its cap, left out of the rates. */
  | 'interrupted'
  /** The budget did not leave room for the run's cap: not run. */
  | 'skipped-budget'
  /** The bench stopped before this run. */
  | 'skipped-stopped'

export interface RunCost {
  /** `total_cost_usd` of the host: an estimate at list price, not a bill. Decimal string, rounded up at 1e-8. */
  estimateUsd: string
  /** The host's own label for the price table that priced the model: only `list` is an estimate at list price. */
  priceBasis: string[]
  capUsd: string
  overshootUsd: string
}

export interface LedgerRecord {
  schema: 1
  benchId: string
  runId: string
  sequence: number
  startedAt: string
  ticket: number
  kind: TaskKind
  candidate: Candidate & { id: string }
  status: RunStatus
  reason?: string
  /** The exact model ids that answered, from the host's own report. */
  answeredModels: string[]
  /** Other models of `modelUsage`: Claude Code's own small requests. Their cost is in the run's cost; they never decide which model answered. */
  helperModels: string[]
  cost: RunCost | null
  /** Wall-clock time of the whole run in milliseconds, workspace set-up and grading excluded. */
  wallClockMs: number | null
  apiDurationMs: number | null
  numTurns: number | null
  subtype: string | null
  cliVersion: string | null
  apiKeySource: string | null
  usage: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>
  grade: GradeResult | null
  transcript: string | null
  notes: string[]
  /** A digest of the prompt this run was given, byte for byte. Absent in a ledger written before it was recorded (all of them are the first prompt of their task). */
  promptDigest?: string
  /**
   * The edits of the task's files that the host refused in this run (relative paths, inside the workspace). Informational: a run is `edit-refused` only when the
   * model could write nothing of what the task needs; a run that wrote a needed file and was refused another is graded, and lists the refusal here.
   */
  refusedEdits?: string[]
  /**
   * What the runner decided about the files the task needs, written by every run it makes: the ones the host refused (`refused`) and, only when something
   * was refused, since only then does it decide, the ones that differ from the pre-fix tree in the workspace once the session ended (`changed`, read from the
   * files and never from the write calls: a shell edit and a path spelled with `..` are writes too). The merge keeps this verdict whatever the transcript
   * says, and reads a transcript only for a ledger that has none (one written by an earlier runner).
   */
  refusal?: { refused: string[]; changed?: string[] }
  /**
   * Set by the report only, never written to a ledger: why a run of this ledger is not one of the measurements of its candidate (a refused edit, the prompt of
   * its task changed since, a second run of a cell already measured). Its cost stays in what the candidate spent.
   */
  setAside?: string
  /** Report only: which kind of reason `setAside` is. */
  setAsideKind?: SetAsideKind
  /** Report only: the writes the host refused that its transcript shows (repository paths), whatever the reason it was set aside for. */
  refusalSeen?: string[]
  /** Report only: the run of another bench that measured this cell after this one was set aside. */
  replayedBy?: string
  /** Report only: the bench (its folder) this run comes from. */
  fromBench?: string
}

export type SetAsideKind = 'refused-edit' | 'prompt' | 'duplicate' | 'task-gone' | 'unverified'
