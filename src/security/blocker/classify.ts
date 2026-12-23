import { posix } from 'node:path'

import type { GithubRepository } from '../../lines/protection'
import { declarationProblems, parseDeclaration } from '../scan-declaration'
import {
  CLASSIFY_VERSION,
  FOLLOW_UPS,
  REASON_SENTENCES,
  VERDICT_SENTENCES,
  ORDINARY_RED_CHECK,
  type ClassifiedAdvisory,
  type ClassifyAnswer,
  type NotClassifiedReason,
  type NotScanReason
} from './contract'
import { ARTIFACT_MAX_BYTES, downloadArtifact, ForgeFailure, readArtifacts, readCheckRuns, readDiff, readPullRequest, readRun, type ForgeFailureKind, type GhApi, type WorkflowRun } from './forge'
import { classifyOwnership } from './ownership'
import { readScanReport, REPORT_MAX_BYTES } from './report'
import { checkMatcher, clean, globMatcher, normalizeCheck } from './text'
import { readZipEntry } from './zip'

/**
 * `sf security classify` (#1522, FR-WORKFLOW-09): for a failing check of a pull request, is it the declared dependency scan, and if so which of the
 * blocking advisories of its report are the pull request's own and which are shared. See `contract.ts` for the answer, and `ownership.ts` for whose an
 * advisory is.
 *
 * The question is answered in this order, and stops at the first thing that cannot be said safely, with the reason (an ordinary red check, never `shared`):
 *
 * 1. the declaration (`security.scan`): no scan, or a check that is not one of its checks, is `not-scan` (AC-1); a declaration that is not usable is not read;
 * 2. the pull request: open, and not from a fork (a fork writes the workflow that writes the report);
 * 3. the check of its head commit and the run of that check, which must be for that commit;
 * 4. the report: the artifact of the run that the declaration names, its `report.json`, bounded and strict (AC-2). The log of the run is never read (AC-2);
 * 5. its status: `scanner-input-failure`, or no blocking advisory, is not classified (AC-5);
 * 6. the diff of the pull request, whole or not at all, and a workflow file of the scan that it changes is a report that cannot be trusted;
 * 7. whose each blocking advisory is (AC-3), and the verdict: `own`, `shared`, or `split` (AC-4).
 *
 * Only reads: every call is a `GET`. Nothing is written on GitHub or on disk, and nothing of the report, the artifact or the diff is executed.
 */

export interface ClassifyInput {
  /** `security.scan` of the manifest, as it was read: unchecked. */
  scan: unknown
  /** The repository the `origin` remote names, or `null` when it is not a GitHub repository. */
  repository: GithubRepository | null
  pullRequest: number
  /** The check, as the pull request shows it (`<workflow> / <job>`), or the name of the job. */
  check: string
}

export interface ClassifyDeps {
  gh: GhApi
}

/** What stops the classification, with the answer it gives. */
class Stop extends Error {
  constructor(
    readonly reason: NotClassifiedReason | NotScanReason,
    readonly notScan = false
  ) {
    super(reason)
  }
}

interface Context {
  scan: boolean | null
  head: ClassifyAnswer['head']
  report: ClassifyAnswer['report']
}

/** The checks that are red: a run that failed, ran out of time or never started. A cancelled run (the next push cancels the last) is not a verdict. */
const FAILING = new Set(['failure', 'timed_out', 'startup_failure'])
/** What the pull request writes after the name of a check: the event that ran it. */
const EVENT_SUFFIX = /\s+\((?:pull_request|pull_request_target|push|workflow_dispatch|schedule|merge_group|workflow_run|release|repository_dispatch)\)\s*$/i

const SEPARATOR = ' / '

const tidy = (path: string): string => path.replace(/^(\.\/)+/, '')

/** The reason a failed call gives. A `404` is "no access" for a repository GitHub does not tell a person who may not read it from one that does not exist. */
function failureReason(kind: ForgeFailureKind): NotClassifiedReason {
  switch (kind) {
    case 'gh-missing':
      return 'gh-missing'
    case 'no-access':
    case 'not-found':
      return 'no-access'
    case 'rate-limited':
      return 'rate-limited'
    case 'no-network':
      return 'no-network'
    default:
      return 'forge-error'
  }
}

/** Could a bare job name be the end of one of the checks `workflow / job` that the declaration names? Only then is the workflow of the job worth asking for. */
function couldBeBare(patterns: string[], name: string): boolean {
  return patterns.some((pattern) => {
    const normal = normalizeCheck(pattern)
    const at = normal.lastIndexOf(SEPARATOR)
    return checkMatcher(at < 0 ? normal : normal.slice(at + SEPARATOR.length))(name)
  })
}

function answerOf(
  input: ClassifyInput,
  context: Context,
  fields: Pick<ClassifyAnswer, 'verdict' | 'classified' | 'reason' | 'message'> & Partial<Pick<ClassifyAnswer, 'own' | 'shared'>>
): ClassifyAnswer {
  const own = fields.own ?? []
  const shared = fields.shared ?? []
  return {
    securityClassifyVersion: CLASSIFY_VERSION,
    pullRequest: input.pullRequest,
    check: clean(input.check, 200),
    verdict: fields.verdict,
    classified: fields.classified,
    scan: context.scan,
    reason: fields.reason,
    message: fields.message,
    head: context.head,
    report: context.report,
    own,
    shared,
    counts: { blocking: own.length + shared.length, own: own.length, shared: shared.length }
  }
}

/**
 * Say whether a failing check of a pull request is the declared dependency scan, and whose its blocking advisories are. Never throws: whatever goes wrong,
 * from a refused call to a report that is not a report, is a `not-classified` answer with its reason.
 */
export async function classifyBlocker(input: ClassifyInput, deps: ClassifyDeps): Promise<ClassifyAnswer> {
  const context: Context = { scan: null, head: null, report: null }
  try {
    return await classify(input, deps, context)
  } catch (error) {
    if (error instanceof Stop) {
      if (error.notScan) {
        context.scan = false
        return answerOf(input, context, { verdict: 'not-scan', classified: false, reason: error.reason as NotScanReason, message: `${REASON_SENTENCES[error.reason]} ${ORDINARY_RED_CHECK}` })
      }
      return notClassified(input, context, error.reason as NotClassifiedReason)
    }
    return notClassified(input, context, error instanceof ForgeFailure ? failureReason(error.kind) : 'forge-error')
  }
}

function notClassified(input: ClassifyInput, context: Context, reason: NotClassifiedReason): ClassifyAnswer {
  return answerOf(input, context, { verdict: 'not-classified', classified: false, reason, message: `Not classified: ${REASON_SENTENCES[reason]} ${FOLLOW_UPS[reason] ?? ORDINARY_RED_CHECK}` })
}

async function classify(input: ClassifyInput, deps: ClassifyDeps, context: Context): Promise<ClassifyAnswer> {
  const { gh } = deps

  // 1. the declaration
  if (input.scan === undefined || input.scan === null) throw new Stop('no-scan-declared', true)
  const parsed = parseDeclaration(input.scan)
  if (!parsed.ok || declarationProblems(parsed.declaration).length > 0) throw new Stop('declaration-invalid')
  const declaration = parsed.declaration
  const matchers = declaration.checks.map((pattern) => checkMatcher(pattern))
  const name = input.check.replace(EVENT_SUFFIX, '').trim()
  const wanted = normalizeCheck(name)

  // The check is asked for as `workflow / job`, which the declaration may name whole, or as the job alone. A job alone is placed in its workflow, which only
  // the forge knows, and only when a declared check could end with it.
  const declaredByName = matchers.some((matches) => matches(name))
  if (!declaredByName && (name.includes(SEPARATOR) || !couldBeBare(declaration.checks, name))) throw new Stop('check-not-declared', true)
  const reportDeclared = declaration.report
  const checkReport = (): NonNullable<typeof reportDeclared> => {
    if (reportDeclared === undefined) throw new Stop('no-report-declared')
    if (reportDeclared.format !== undefined && reportDeclared.format !== '' && reportDeclared.format !== 'moltenterm') throw new Stop('report-format-unsupported')
    return reportDeclared
  }
  if (declaredByName) {
    context.scan = true
    checkReport()
  }

  // 2. the pull request
  const repository = input.repository
  if (repository === null || /^\.{1,2}$/.test(repository.owner) || /^\.{1,2}$/.test(repository.repo)) throw new Stop('unsupported-forge')
  const pullRequest = await readPullRequest(gh, repository, input.pullRequest)
  context.head = { sha: pullRequest.headSha, base: clean(pullRequest.base, 200) }
  if (!pullRequest.open) throw new Stop('pull-request-closed')
  if (pullRequest.fork) throw new Stop('fork-pull-request')

  // 3. the check, and the run it is a job of
  const checks = await readCheckRuns(gh, repository, pullRequest.headSha)
  const named = checks.filter((check) => {
    const job = normalizeCheck(check.name)
    return wanted === job || wanted.endsWith(`${SEPARATOR}${job}`)
  })
  const runs = new Map<number, WorkflowRun>()
  for (const check of named) {
    if (check.runId !== null && !runs.has(check.runId)) {
      if (runs.size >= 5) throw new Stop('ambiguous-check')
      runs.set(check.runId, await readRun(gh, repository, check.runId))
    }
  }
  const candidates = named
    .map((check) => ({ check, names: [check.name, ...(check.runId === null ? [] : [`${runs.get(check.runId)?.workflow ?? ''}${SEPARATOR}${check.name}`])] }))
    .filter(({ names }) => names.some((candidate) => normalizeCheck(candidate) === wanted))
    .filter(({ names }) => declaredByName || names.some((candidate) => matchers.some((matches) => matches(candidate))))
  if (candidates.length === 0) {
    if (!declaredByName && named.length > 0) throw new Stop('check-not-declared', true)
    throw new Stop('check-not-found')
  }
  context.scan = true
  checkReport()
  const failing = candidates.filter(({ check }) => check.status === 'completed' && check.conclusion !== null && FAILING.has(check.conclusion))
  if (failing.length === 0) throw new Stop(candidates.some(({ check }) => check.status !== 'completed') ? 'check-pending' : 'check-not-failing')
  if (new Set(failing.map(({ check }) => check.runId ?? check.name)).size > 1) throw new Stop('ambiguous-check')
  const runId = failing[0].check.runId
  const run = runId === null ? undefined : runs.get(runId)
  if (run === undefined) throw new Stop('not-an-actions-job')
  if (run.headSha !== pullRequest.headSha) throw new Stop('run-not-for-head')

  // 4. the report of the run, from its artifact
  const report = checkReport()
  const matchesArtifact = globMatcher(report.artifact.trim())
  const artifacts = (await readArtifacts(gh, repository, run.id)).filter((artifact) => matchesArtifact(artifact.name)).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  if (artifacts.length === 0) throw new Stop('no-report')
  const artifact = artifacts[0]
  if (artifact.headSha !== null && artifact.headSha !== pullRequest.headSha) throw new Stop('run-not-for-head')
  if (artifact.expired) throw new Stop('report-expired')
  if (artifact.size > ARTIFACT_MAX_BYTES) throw new Stop('report-too-large')
  let archive: Buffer
  try {
    archive = await downloadArtifact(gh, repository, artifact.id, artifact.size)
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error
    if (error.kind === 'gone') throw new Stop('report-expired')
    if (error.kind === 'not-found') throw new Stop('no-report')
    if (error.kind === 'too-large') throw new Stop('report-too-large')
    throw error
  }
  const file = tidy(posix.normalize((report.file ?? '').trim() || 'report.json'))
  const entry = readZipEntry(archive, file, REPORT_MAX_BYTES)
  if (!entry.ok) throw new Stop(entry.reason === 'too-large' ? 'report-too-large' : 'report-unreadable')
  const read = readScanReport(entry.data)
  if (!read.ok) throw new Stop(read.reason)
  context.report = { status: read.report.status, generatedAt: read.report.generatedAt, run: run.id, artifact: clean(artifact.name, 200) }

  // 5. what the report says
  if (read.report.status === 'scanner-input-failure') throw new Stop('scanner-input-failure')
  if (read.report.status !== 'blocked-policy' || read.report.blocking.length === 0) throw new Stop('no-blocking-advisory')

  // 6. the diff, whole, for the head the report is about
  const diff = await readDiff(gh, repository, input.pullRequest, pullRequest.changedFiles)
  if (diff === 'truncated') throw new Stop('diff-truncated')
  const again = await readPullRequest(gh, repository, input.pullRequest)
  if (again.headSha !== pullRequest.headSha) throw new Stop('run-not-for-head')
  if (diff.some((changed) => tidy(changed.path) === run.path || (changed.previous !== null && tidy(changed.previous) === run.path))) throw new Stop('scan-changed')

  // 7. whose each blocking advisory is
  const classified = classifyOwnership({ advisories: read.report.blocking, coverage: read.report.coverage, changed: diff, dependencyFiles: declaration.dependencyfiles ?? [] })
  const tidyAdvisory = (advisory: ClassifiedAdvisory): ClassifiedAdvisory => ({
    id: clean(advisory.id, 64),
    ecosystem: advisory.ecosystem,
    package: clean(advisory.package, 256),
    version: advisory.version === null ? null : clean(advisory.version, 64),
    fixedVersion: advisory.fixedVersion === null ? null : clean(advisory.fixedVersion, 64),
    severity: advisory.severity,
    surface: advisory.surface,
    location: clean(advisory.location, 400),
    reason: advisory.reason,
    files: advisory.files.map((path) => clean(path, 300))
  })
  const own = classified.filter((advisory) => advisory.reason === 'dependency-file-changed').map(tidyAdvisory)
  const shared = classified.filter((advisory) => advisory.reason === 'no-dependency-file-changed').map(tidyAdvisory)
  const verdict = own.length === 0 ? 'shared' : shared.length === 0 ? 'own' : 'split'
  return answerOf(input, context, { verdict, classified: true, reason: null, message: VERDICT_SENTENCES[verdict], own, shared })
}
