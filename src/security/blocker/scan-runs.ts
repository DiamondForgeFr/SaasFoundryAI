import { posix } from 'node:path'

import type { GithubRepository } from '../../lines/protection'
import type { DependencyScanReport } from '../scan-declaration'
import { ARTIFACT_MAX_BYTES, downloadArtifact, ForgeFailure, readArtifacts, readCheckRuns, readJobAttempt, readRun, type GhApi, type WorkflowRun } from './forge'
import { tidy } from './ownership'
import { readScanReport, REPORT_MAX_BYTES, type ScanReport } from './report'
import { checkMatcher, clean, globMatcher, normalizeCheck } from './text'
import { readZipEntry } from './zip'

/**
 * The runs of the declared dependency scan on a commit, and the report a run left: what `sf security classify` (#1522) reads of the one run that failed,
 * and what `sf security unblock` (#1525) reads of each pull request a shared blocker lists.
 */

export const SEPARATOR = ' / '

/** The conclusions that are red: a run that failed, ran out of time or never started. A cancelled run (the next push cancels the last) is not a verdict. */
export const FAILING: ReadonlySet<string> = new Set(['failure', 'timed_out', 'startup_failure'])

/** The most check runs of the scan read on one commit: each costs a call for its run. */
const MAX_SCAN_RUNS = 12

/** Could a bare job name be the end of one of the checks `workflow / job` that the declaration names? Only then is the workflow of the job worth asking for. */
export function couldBeBare(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) => {
    const normal = normalizeCheck(pattern)
    const at = normal.lastIndexOf(SEPARATOR)
    return checkMatcher(at < 0 ? normal : normal.slice(at + SEPARATOR.length))(name)
  })
}

/** Is the artifact the one of this attempt? The harness's scan names it `<prefix>-<run number>-<run attempt>`; a name that says neither is the run's only when the run has only ever had one attempt. */
function isOfAttempt(name: string, run: WorkflowRun, attempt: number): boolean {
  const suffix = /-(\d{1,9})-(\d{1,9})$/.exec(name)
  if (suffix !== null) return Number(suffix[1]) === run.runNumber && Number(suffix[2]) === attempt
  return attempt === 1 && run.runAttempt === 1
}

export type ReportReason = 'not-an-actions-job' | 'no-report' | 'report-not-for-attempt' | 'run-not-for-head' | 'report-expired' | 'report-too-large' | 'report-unreadable' | 'report-invalid'

export type RunReport = { ok: true; report: ScanReport; artifact: string } | { ok: false; reason: ReportReason }

/**
 * The report of a run, from its artifact, of the attempt that produced the job of the check: a re-run leaves an artifact for each attempt, and the one of an
 * earlier attempt says nothing about the check of this one. The log of the run is never read for it. Throws a `ForgeFailure` for a call that failed in a way
 * that says nothing about the report.
 */
export async function readReportOfRun(gh: GhApi, repository: GithubRepository, declared: DependencyScanReport, run: WorkflowRun, jobId: number, headSha: string): Promise<RunReport> {
  const not = (reason: ReportReason): RunReport => ({ ok: false, reason })
  let attempt: number
  try {
    attempt = await readJobAttempt(gh, repository, jobId, run.id)
  } catch (error) {
    if (error instanceof ForgeFailure && error.kind === 'not-found') return not('not-an-actions-job')
    throw error
  }
  const matchesArtifact = globMatcher(declared.artifact.trim())
  const named = (await readArtifacts(gh, repository, run.id)).filter((candidate) => matchesArtifact(candidate.name))
  if (named.length === 0) return not('no-report')
  const artifacts = named.filter((candidate) => isOfAttempt(candidate.name, run, attempt)).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  if (artifacts.length === 0) return not('report-not-for-attempt')
  const artifact = artifacts[0]
  if (artifact.headSha !== null && artifact.headSha !== headSha) return not('run-not-for-head')
  if (artifact.expired) return not('report-expired')
  if (artifact.size > ARTIFACT_MAX_BYTES) return not('report-too-large')
  let archive: Buffer
  try {
    archive = await downloadArtifact(gh, repository, artifact.id, artifact.size)
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error
    if (error.kind === 'gone') return not('report-expired')
    if (error.kind === 'not-found') return not('no-report')
    if (error.kind === 'too-large') return not('report-too-large')
    throw error
  }
  const file = tidy(posix.normalize((declared.file ?? '').trim() || 'report.json'))
  const entry = readZipEntry(archive, file, REPORT_MAX_BYTES)
  if (!entry.ok) return not(entry.reason === 'too-large' ? 'report-too-large' : 'report-unreadable')
  const read = readScanReport(entry.data)
  if (!read.ok) return not(read.reason)
  return { ok: true, report: read.report, artifact: clean(artifact.name, 200) }
}

export interface ScanRun {
  /** `<workflow> / <job>` as a pull request shows it, or the name of a check that is no job of Actions, normalised. */
  group: string
  /** The same as the forge writes it, cleaned, to be shown. */
  label: string
  /** The name of the check run alone, which a declaration may name too. */
  name: string
  status: string
  conclusion: string | null
  jobId: number | null
  run: WorkflowRun | null
}

/**
 * The check runs of the declared scan on a commit, newest run first: a check whose name, or `<workflow> / <name>`, the declaration names. GitHub answers one
 * check run of each name for each run, so a workflow that ran twice on a commit (a push to a draft, then a dispatch) is in the list twice.
 */
export async function readScanRuns(gh: GhApi, repository: GithubRepository, patterns: readonly string[], headSha: string): Promise<ScanRun[]> {
  const matchers = patterns.map((pattern) => checkMatcher(pattern))
  const declared = (name: string): boolean => matchers.some((matches) => matches(name))
  const candidates = (await readCheckRuns(gh, repository, headSha)).filter((check) => declared(check.name) || couldBeBare(patterns, check.name)).sort((a, b) => (b.runId ?? 0) - (a.runId ?? 0))
  // more runs than are read: an older one could be the one that says, so nothing is said of the list
  if (candidates.length > MAX_SCAN_RUNS) throw new ForgeFailure('forge-error')
  const runs = new Map<number, WorkflowRun>()
  const found: ScanRun[] = []
  for (const check of candidates) {
    let run: WorkflowRun | null = null
    if (check.runId !== null) {
      run = runs.get(check.runId) ?? (await readRun(gh, repository, check.runId))
      runs.set(check.runId, run)
    }
    const whole = run === null ? check.name : `${run.workflow}${SEPARATOR}${check.name}`
    if (!declared(check.name) && !declared(whole)) continue
    found.push({ group: normalizeCheck(whole), label: clean(whole, 200), name: check.name, status: check.status, conclusion: check.conclusion, jobId: check.jobId, run })
  }
  return found
}

/** The declared checks that none of these runs is a run of. Each declared check needs one of its own: the others say nothing of what it would find. */
export function unrunChecks(patterns: readonly string[], runs: readonly ScanRun[]): string[] {
  return patterns.filter((pattern) => {
    const matches = checkMatcher(pattern)
    return !runs.some((run) => matches(run.name) || matches(run.group))
  })
}
