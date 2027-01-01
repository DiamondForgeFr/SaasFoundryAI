/**
 * The answer of `sf security classify` (#1522, FR-WORKFLOW-09, DS-WORKFLOW-01): the contract every coding agent and MoltenTerm read, and the tickets
 * that build on it (one ticket per block, the delegation of the fix, the merge message, the documentation of the flow).
 *
 * The answer is **versioned** (`securityClassifyVersion`) and **stable**: a key is never renamed or given another meaning inside a version, a verdict or
 * a reason is never removed, and a new one is added only with a bump of the version when a reader that does not know it would read it as something else.
 * The lists below are the documented ones: `docs/cli/sf-security.md` (and its French page) say each one, and a spec fails when a page and a list differ.
 *
 * ## What a verdict says
 *
 * | verdict          | `classified` | what the agent does                                                                                          |
 * | ---------------- | ------------ | ------------------------------------------------------------------------------------------------------------ |
 * | `not-scan`       | `false`      | The check is not the declared scan: an ordinary red check, today's rule of In Review                         |
 * | `not-classified` | `false`      | It is the declared scan, but nothing safe can be said (`reason`): an ordinary red check, and the agent says so |
 * | `own`            | `true`       | Every blocking advisory comes from the pull request's own diff: fixed in the pull request, as today          |
 * | `shared`         | `true`       | No blocking advisory comes from the diff: a shared blocker, never fixed inside this pull request             |
 * | `split`          | `true`       | Both kinds: the pull request fixes `own`, and `shared` is a shared blocker                                   |
 *
 * ## The safe side
 *
 * The report, the artifact, the diff and every field in them are data written by whoever opened the pull request or by a program they changed. The
 * command reads each with a bound and a strict shape, executes nothing, takes no path from them, and answers `not-classified` whenever anything is
 * missing, cut, too large, inconsistent or of a shape it does not know: **never `shared`**. An advisory is `shared` only when the diff changes no
 * dependency file that could bring it, or, for an npm lockfile the diff changes, when the lockfile of the merge base is compared with the one of the head and
 * holds the package as it is now (same version, same place, same flags, same `resolved` and `integrity`, reached from the same workspaces). Whatever cannot
 * be compared is `own`.
 */

/** The version of the answer. */
export const CLASSIFY_VERSION = 1

export const VERDICTS = ['not-scan', 'not-classified', 'own', 'shared', 'split'] as const
export type Verdict = (typeof VERDICTS)[number]

/** Why a check is not the declared scan (`verdict: not-scan`). */
export const NOT_SCAN_REASONS = ['no-scan-declared', 'check-not-declared'] as const
export type NotScanReason = (typeof NOT_SCAN_REASONS)[number]

/**
 * Why a declared scan was not classified (`verdict: not-classified`). The agent treats each one as an ordinary red check; the code says which, so that a
 * person can tell a missing access from a report that was cut.
 */
export const NOT_CLASSIFIED_REASONS = [
  // what the project declares
  'declaration-invalid',
  'no-report-declared',
  'report-format-unsupported',
  // GitHub, told apart
  'unsupported-forge',
  'gh-missing',
  'no-access',
  'rate-limited',
  'no-network',
  'forge-error',
  // the pull request and its check
  'pull-request-closed',
  'fork-pull-request',
  'check-not-found',
  'check-not-failing',
  'check-pending',
  'ambiguous-check',
  'not-an-actions-job',
  'run-not-for-head',
  // the report
  'no-report',
  'report-not-for-attempt',
  'report-expired',
  'report-too-large',
  'report-unreadable',
  'report-invalid',
  'scanner-input-failure',
  'no-blocking-advisory',
  // the diff
  'diff-truncated',
  'scan-changed',
  'declaration-changed',
  'declaration-unverified'
] as const
export type NotClassifiedReason = (typeof NOT_CLASSIFIED_REASONS)[number]

/**
 * Why an advisory is the pull request's own, or shared: the rule that decided. It is stable: a reader can tell a file that was only seen to change from a
 * lockfile that was compared.
 *
 * - `dependency-file-changed` (own): a dependency file of the diff could bring it (the file rule), and no comparison applies: a Go module, a declared
 *   dependency file, a file other than the lockfile and the manifests, a lockfile that is not in the diff;
 * - `lockfile-entry-changed` (own): the lockfile was compared with the one of the merge base, and the package is not there as it is now;
 * - `lockfile-not-compared` (own): the lockfile is in the diff but could not be compared (no version, file missing, lockfile version 1, unreadable, too
 *   large, a failed read), which is the safe answer;
 * - `lockfile-entry-unchanged` (shared): the lockfile is in the diff, and the package is in it, as it was at the merge base;
 * - `no-dependency-file-changed` (shared): the diff changes none of the files that could bring it.
 */
export const ADVISORY_REASONS = ['dependency-file-changed', 'lockfile-entry-changed', 'lockfile-not-compared', 'lockfile-entry-unchanged', 'no-dependency-file-changed'] as const
export type AdvisoryReason = (typeof ADVISORY_REASONS)[number]

/** The reasons of an advisory that is shared: every other one is the pull request's own. */
export const SHARED_ADVISORY_REASONS: readonly AdvisoryReason[] = ['lockfile-entry-unchanged', 'no-dependency-file-changed']

/** One blocking advisory of the report, as much of it as a reader of the answer needs. */
export interface BlockingAdvisory {
  id: string
  ecosystem: 'npm' | 'go'
  package: string
  version: string | null
  fixedVersion: string | null
  severity: string
  surface: string
  /** The directory of the lockfile or the Go module, relative to the project root (`.` for the root). */
  location: string
}

export interface ClassifiedAdvisory extends BlockingAdvisory {
  reason: AdvisoryReason
  /** The dependency files of the diff that could bring the advisory (five at most), for an own advisory; empty for a shared one. */
  files: string[]
}

export interface ClassifyAnswer {
  securityClassifyVersion: typeof CLASSIFY_VERSION
  pullRequest: number
  /** The check as it was asked, with the characters a terminal acts on replaced and cut to 200. */
  check: string
  verdict: Verdict
  /** `true` for `own`, `shared` and `split`. */
  classified: boolean
  /** Is the check the declared scan? `null` when the declaration could not be read, so the question has no answer. */
  scan: boolean | null
  /** Why the check is not the scan or was not classified; `null` for a classified verdict. */
  reason: NotScanReason | NotClassifiedReason | null
  /** What to do, in one sentence. It is written by this command: no word of the report or of the diff is in it. */
  message: string
  /** The commit the verdict is about, and the branch the pull request goes into. */
  head: { sha: string; base: string } | null
  /** The report that was read: its status and date, the run and the artifact it came from. */
  report: { status: string; generatedAt: string; run: number; artifact: string } | null
  /** The blocking advisories whose package or module appears because of a dependency file this pull request changes. */
  own: ClassifiedAdvisory[]
  /** The blocking advisories the diff does not bring. */
  shared: ClassifiedAdvisory[]
  counts: { blocking: number; own: number; shared: number }
}

/** What `--json` prints, with exit code 1, when the command cannot be used (no manifest, a `--pr` or a `--check` that is not valid): the version is there too, so that a reader of the stream needs no other way to know what it is reading. */
export interface ClassifyFailure {
  securityClassifyVersion: typeof CLASSIFY_VERSION
  error: string
}

/** What each reason says, in a sentence this command wrote. */
export const REASON_SENTENCES: Readonly<Record<NotScanReason | NotClassifiedReason, string>> = {
  'no-scan-declared': 'The project declares no dependency scan (security.scan in .saasfoundry.json).',
  'check-not-declared': 'This check is not one of the checks of the declared dependency scan (security.scan.checks).',
  'declaration-invalid': 'The dependency scan declaration in .saasfoundry.json is not usable.',
  'no-report-declared': 'The declared scan names no report (security.scan.report): its advisories cannot be read.',
  'report-format-unsupported': 'The declared report is not in the moltenterm format this command reads.',
  'unsupported-forge': 'The origin remote is not a GitHub repository this command can read.',
  'gh-missing': 'The GitHub CLI (gh) is not installed.',
  'no-access': 'GitHub refused the read: gh is not signed in, or has no access to the repository.',
  'rate-limited': "GitHub's rate limit was reached.",
  'no-network': 'GitHub could not be reached.',
  'forge-error': 'GitHub answered something this command cannot use.',
  'pull-request-closed': 'The pull request is closed or merged.',
  'fork-pull-request': 'The pull request comes from a fork: its workflow, and so its report, is not trusted.',
  'check-not-found': 'The pull request has no check of that name on its head commit.',
  'check-not-failing': 'The check is not failing.',
  'check-pending': 'The check has not finished.',
  'ambiguous-check': 'Several failing checks of the pull request have that name.',
  'not-an-actions-job': 'The check is not a GitHub Actions job, so it has no run and no report.',
  'run-not-for-head': "The run of the check is not for the pull request's head commit.",
  'no-report': 'The run left no report artifact.',
  'report-not-for-attempt': 'The report artifacts of the run are not from the attempt that produced the failing check.',
  'report-expired': 'The report artifact of the run has expired.',
  'report-too-large': 'The report artifact is larger than this command reads.',
  'report-unreadable': 'The report artifact does not hold the report file, or cannot be opened.',
  'report-invalid': 'The report is cut, inconsistent or not in the shape of report version 1.',
  'scanner-input-failure': 'The scan could not give a verdict (scanner-input-failure): its report names no advisory to classify.',
  'no-blocking-advisory': 'The report holds no blocking advisory, so the check is red for another reason.',
  'diff-truncated': "The pull request's diff is longer than GitHub lists: a dependency file could be missing from it.",
  'scan-changed': 'The pull request changes the workflow, the npm configuration or another file the scan runs from, so its report cannot be trusted.',
  'declaration-changed': 'The pull request changes the declaration of the scan (security.scan in .saasfoundry.json), so the declaration cannot be trusted.',
  'declaration-unverified': 'The pull request changes .saasfoundry.json and the declaration of the scan could not be compared with the one before the change.'
}

/** What the agent does with each verdict, in a sentence. */
export const VERDICT_SENTENCES: Readonly<Record<'own' | 'shared' | 'split', string>> = {
  own: 'Every blocking advisory comes from a dependency file this pull request changes: fix it in this pull request, as for any red check.',
  shared: "No blocking advisory comes from this pull request's diff: it is a shared blocker, not this pull request's defect. Do not fix it inside this pull request.",
  split: "Some blocking advisories come from this pull request's diff and the others do not: fix the own advisories in this pull request; the shared ones are a shared blocker, not fixed here."
}

/** The sentence that tells an agent to go on as it does for any red check. */
export const ORDINARY_RED_CHECK = 'Treat it as an ordinary red check.'

/** What follows a reason that is no block at all: the check is not red, so there is no red check to go on with. */
export const FOLLOW_UPS: Readonly<Partial<Record<NotClassifiedReason, string>>> = {
  'check-not-failing': 'There is no failing check to classify.',
  'check-pending': 'Ask again when it has finished.'
}
