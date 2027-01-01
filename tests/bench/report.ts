import { newestListedOf } from '../../src/harness/model-prices'
import { familyOf, isFamilyAlias, versionKey } from '../../src/harness/model-versions'
import { add, compare, display, scale, text, usd, zero, type Usd } from './money'
import { verdictOf } from './regrade'
import type { LedgerRecord, TaskKind } from './types'

/**
 * The report and the proposals of a bench run (#934). Both are files: nothing here, and nothing in the bench, writes to the
 * routing grid or to `sf agents routing`. A proposal is evidence for a person to read; applying one is a change of its own,
 * made by hand, with its own review.
 *
 * The metric is the cost of delivering the work, not the cost of an attempt: the money of every run of a candidate,
 * failures and errors included, divided by the number of tasks it passed, with the wall-clock time beside it.
 */

/** The rule of the shipped grid (NFR-AEX-004): the cheapest candidate within 5 points of the best score at no more than half its cost. */
export const SCORE_MARGIN = 0.05
export const COST_RATIO = 0.5
/** Below this many tasks of a kind, a proposal says its sample is small. */
export const SMALL_SAMPLE = 8

/**
 * The part of `src/harness/routing-grid.json` the proposals read. A Claude Code entry of the grid names a family alias (`opus`), which Claude Code
 * resolves to a version of the family (#1516); the evidence of a measured entry says the version it was measured on (`measuredOn`). A Codex or a
 * Kimi Code entry names a model.
 */
export interface GridSnapshot {
  gridVersion: number
  tiers: Record<string, Record<string, { model: string; effort: string }>>
  kinds: Record<string, { tier: string; evidence?: Record<string, { measuredOn?: string }> }>
}

export interface CandidateStats {
  candidate: string
  provider: string
  model: string
  effort: string
  planned: number
  graded: number
  /** Runs cut off by a deadline, a cost cap or a turn limit: failed attempts, with their cost. */
  cutOff: number
  /** Graded runs and cut-off runs: the denominator of the pass rate. An infrastructure error is not an attempt of the candidate. */
  attempts: number
  /** The tasks passed, as the scope rule counts them (`regrade.ts`): a run that failed only for the documentation or the tests it wrote outside the scope is a pass here. */
  passed: number
  /** Graded runs the scope rule turned from a fail into a pass: the verdict the ledger holds is a fail, the verdict counted is a pass. */
  regraded: number
  /** The tasks this candidate attempted (graded or cut off), sorted: two efforts are compared like for like only on the same tasks. */
  tickets: number[]
  /** Attempts that reported no cost: their money is unknown, never zero. */
  unpricedAttempts: number
  /** Graded runs that updated documentation outside the scope of their task: extra work, never carried. */
  docsUpdated: number
  /** Graded runs that wrote a spec of their own or changed a test outside the scope of their task: extra work, never carried. */
  testsWritten: number
  /** Infrastructure errors (no session, no result, a crash, a refused edit, a grading that failed): left out of the rates, counted here. */
  errors: number
  invalid: number
  skipped: number
  /** Runs that are not measurements of this candidate (see `merge.ts`): out of the rates, out of the cost per passed task, counted in what the candidate spent. */
  setAside: number
  passRate: number | null
  /** 95% Wilson interval of the pass rate. */
  interval: [number, number] | null
  /** Everything the candidate spent, the runs set aside included: what the budget was charged. */
  spent: Usd
  /** What the runs set aside spent. Not a cost of delivering the work with this candidate, so it is in neither the cost per passed task nor the proposals. */
  setAsideSpent: Usd
  /** The money of the runs that measure this candidate (a run set aside and an `edit-refused` run measured the session): what the cost per passed task divides, the same basis as the proposals', in a single bench and in a merge. */
  measuredSpent: Usd
  costPerPassed: Usd | null
  costPerAttempt: Usd | null
  wallClockMs: number
  wallClockPerPassedMs: number | null
  medianWallClockMs: number | null
  answeredModels: string[]
}

export interface Proposal {
  id: string
  kind: TaskKind
  /**
   * What the grid has for the kind, as the grid names it. `resolvesTo` is the version an alias entry gives today (the newest version of its family the
   * price catalogue lists); `measuredOn` is the version the grid's own evidence for the entry was measured on.
   */
  current: { tier: string; model: string; effort: string; resolvesTo?: string; measuredOn?: string } | null
  /**
   * What the bench proposes, named as the grid names a candidate: a version of a family is proposed as its **family alias** and its effort, with
   * `measuredOn` the version the bench measured. A model no family is known for (Codex, Kimi Code, a version nobody lists) is named as it is.
   */
  proposed: { model: string; effort: string; provider: string; measuredOn?: string } | null
  /**
   * True when the proposal names what the grid already has for the kind **and** the grid would run the version the bench measured: an alias entry
   * resolves to the newest version of its family, so a result on an older version is not the entry as it runs today.
   */
  unchanged: boolean
  rule: string
  sampleSize: number
  confidence: 'low' | 'ok'
  /**
   * Whether the corpus told these candidates apart on quality: some candidate's pass rate is below the best one's by more than the two intervals overlap.
   * When it did not, the proposal is the cheapest candidate that passed, not one shown to do harder work as well.
   */
  separates: boolean
  completeTasks: boolean
  evidence: { candidate: string; passRate: number | null; costPerPassedUsd: string | null; wallClockPerPassedMs: number | null; attempts: number; passed: number; regraded: number }[]
  reason: string
}

export interface ProposalsFile {
  schema: 1
  benchId: string
  generatedAt: string
  /** Always false: nothing applies a proposal. */
  applied: false
  note: string
  proposals: Proposal[]
}

const wilson = (passed: number, total: number): [number, number] | null => {
  if (total === 0) return null
  const z = 1.96
  const p = passed / total
  const centre = (p + (z * z) / (2 * total)) / (1 + (z * z) / total)
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / (1 + (z * z) / total)
  return [Math.max(0, centre - margin), Math.min(1, centre + margin)]
}

const median = (values: number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const isRun = (record: LedgerRecord): boolean => record.cost !== null

/** A run that counts as a measurement: not set aside by the merge of several benches. */
const counts = (record: LedgerRecord): boolean => record.setAside === undefined

const INFRASTRUCTURE_STATUSES = ['error', 'isolation-failed', 'interrupted', 'edit-refused']

/** Text the model or its tests wrote, in a fence longer than any run of backticks inside it: it cannot close the fence early and write prose of its own into the report. */
function fenced(language: string, text: string): string[] {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)))
  return [`${fence}${language}`, text, fence]
}

/**
 * Text of a ledger in a line of prose, outside a fence: a reason, a path the model asked for. One line (a newline would start a heading, a list or a table of its
 * own), short, and with what opens a code span, a tag or a link escaped.
 */
export const prose = (value: string, limit = 600): string =>
  value
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
    .replace(/[`<>[\]|\\]/g, (character) => `\\${character}`)

/** A path or a name the model chose, in a code span whose delimiter is longer than any run of backticks inside it, on one line. */
export const span = (value: string, limit = 300): string => {
  const one = value.replace(/\s+/g, ' ').trim().slice(0, limit)
  const fence = '`'.repeat(Math.max(1, ...(one.match(/`+/g) ?? []).map((run) => run.length + 1)))
  return one.startsWith('`') || one.endsWith('`') ? `${fence} ${one} ${fence}` : `${fence}${one}${fence}`
}

/** What the model changed, against the file it started from, to read by hand. */
function diffOf(record: LedgerRecord): string[] {
  const diff = record.grade?.diff?.trim()
  return diff ? [...fenced('diff', diff), ''] : ['_The grading carried no file of the model: there is no diff to read._', '']
}

export function statsOf(candidate: string, records: LedgerRecord[]): CandidateStats {
  const rows = records.filter((record) => record.candidate.id === candidate)
  const first = rows[0]
  // A run set aside is out of every rate and every count of attempts; what it cost stays in what the candidate spent.
  const measured = rows.filter(counts)
  const graded = measured.filter((record) => record.status === 'graded')
  const cutOff = measured.filter((record) => record.status === 'cut-off')
  const attempts = graded.length + cutOff.length
  const verdicts = graded.map((record) => verdictOf(record.grade))
  const passed = verdicts.filter((verdict) => verdict?.passed).length
  const moneyOf = (list: LedgerRecord[]): Usd => list.reduce((sum, record) => (record.cost ? add(sum, usd(record.cost.estimateUsd)) : sum), zero())
  const spent = moneyOf(rows)
  const setAsideSpent = moneyOf(rows.filter((record) => !counts(record)))
  // The cost of delivering the work is the money of the runs that measure the model: a run set aside measured the session, and so did a run whose edit the host
  // refused (`edit-refused`; the merge sets every one aside). One basis in a single bench and in a merge, and the proposals use it too. Both stay in `spent`.
  const delivering = measured.filter((record) => record.status !== 'edit-refused')
  const measuredSpent = moneyOf(delivering)
  const ran = delivering.filter(isRun).length
  const wallClockMs = delivering.reduce((sum, record) => sum + (record.wallClockMs ?? 0), 0)
  return {
    candidate,
    provider: first?.candidate.provider ?? '',
    model: first?.candidate.model ?? '',
    effort: first?.candidate.effort ?? '',
    planned: rows.length,
    graded: graded.length,
    cutOff: cutOff.length,
    attempts,
    passed,
    regraded: verdicts.filter((verdict) => verdict?.regraded).length,
    tickets: [...new Set([...graded, ...cutOff].map((record) => record.ticket))].sort((a, b) => a - b),
    unpricedAttempts: [...graded, ...cutOff].filter((record) => record.cost === null).length,
    docsUpdated: verdicts.filter((verdict) => (verdict?.extra.docs.length ?? 0) > 0).length,
    testsWritten: verdicts.filter((verdict) => (verdict?.extra.tests.length ?? 0) > 0).length,
    errors: measured.filter((record) => INFRASTRUCTURE_STATUSES.includes(record.status)).length,
    invalid: measured.filter((record) => record.status === 'invalid-model').length,
    skipped: measured.filter((record) => record.status === 'skipped-budget' || record.status === 'skipped-stopped').length,
    setAside: rows.length - measured.length,
    passRate: attempts ? passed / attempts : null,
    interval: wilson(passed, attempts),
    spent,
    setAsideSpent,
    measuredSpent,
    // An attempt that reported no cost makes the money of the candidate unknown: no cost per passed task is computed from a sum that left it out.
    costPerPassed: passed > 0 && [...graded, ...cutOff].every((record) => record.cost !== null) ? measuredSpent.divide(BigInt(passed)) : null,
    costPerAttempt: ran > 0 ? measuredSpent.divide(BigInt(ran)) : null,
    wallClockMs,
    wallClockPerPassedMs: passed > 0 ? wallClockMs / passed : null,
    medianWallClockMs: median(delivering.filter(isRun).map((record) => record.wallClockMs ?? 0)),
    answeredModels: [...new Set(rows.flatMap((record) => record.answeredModels))].sort()
  }
}

const candidatesOf = (records: LedgerRecord[]): string[] => [...new Set(records.map((record) => record.candidate.id))]

const isAttemptRecord = (record: LedgerRecord): boolean => record.status === 'graded' || record.status === 'cut-off'

/**
 * The tasks of a kind on which every candidate that attempted the kind has an attempt (graded or cut off): the only ones a comparison between candidates is fair
 * on. A candidate that never ran (a skipped run, a budget that ended first) is not one of them: it has nothing to compare, and counting it would leave no task
 * complete and compare the others on tasks they did not all attempt.
 */
function completeTasks(records: LedgerRecord[], kind: TaskKind): { rows: LedgerRecord[]; tasks: number; candidates: string[]; left: string[] } {
  const inKind = records.filter((record) => record.kind === kind)
  const candidates = candidatesOf(inKind.filter(isAttemptRecord))
  const tickets = [...new Set(inKind.map((record) => record.ticket))].filter((ticket) =>
    candidates.every((candidate) => inKind.some((record) => record.ticket === ticket && record.candidate.id === candidate && isAttemptRecord(record)))
  )
  return { rows: inKind.filter((record) => tickets.includes(record.ticket)), tasks: tickets.length, candidates, left: candidatesOf(inKind).filter((candidate) => !candidates.includes(candidate)) }
}

/**
 * Whether the pass rates tell the candidates apart: some candidate's 95% interval lies wholly below the best candidate's. When they all overlap the best one's,
 * the corpus has not separated them on quality, and the cheapest of them is only the cheapest.
 */
export function separates(stats: CandidateStats[]): boolean {
  const scored = stats.filter((stat) => stat.passRate !== null && stat.interval !== null)
  if (scored.length < 2) return false
  const best = scored.reduce((top, stat) => ((stat.passRate as number) > (top.passRate as number) ? stat : top))
  return scored.some((stat) => stat !== best && (stat.interval as [number, number])[1] < (best.interval as [number, number])[0])
}

const NOT_SEPARATED =
  'The corpus does not separate these candidates on quality (every pass rate lies within the interval of the best one): this is the cheapest candidate that passed these tasks, not one shown to do harder work as well.'

/** A candidate as the grid would name it: its family alias and the version measured, or the model itself when no family is known for it. */
interface GridName {
  model: string
  family?: string
  measuredOn?: string
}

/**
 * A version a bench measured belongs to a family, and the grid names a Claude Code entry by its family (#1516). The family comes from the price
 * catalogue, never from the shape of an id: a version nobody lists, and every Codex or Kimi Code model, keep the name they have.
 */
function gridNameOf(stat: CandidateStats): GridName {
  const family = familyOf(stat.model)
  if (family === undefined) return { model: stat.model }
  if (!isFamilyAlias(stat.model)) return { model: family, family, measuredOn: versionKey(stat.model) }
  // A candidate that names the alias itself: the version it ran is the one that answered, when only one did.
  const answered = stat.answeredModels.filter((model) => !isFamilyAlias(model))
  return { model: family, family, ...(answered.length === 1 ? { measuredOn: versionKey(answered[0]) } : {}) }
}

/** What the grid has for a kind, for the provider of the candidate proposed, with the version an alias gives today and the version its evidence was measured on. */
function currentOf(kind: TaskKind, grid: GridSnapshot | null, provider: string): Proposal['current'] {
  const tier = grid?.kinds[kind]?.tier
  const row = tier ? grid?.tiers[tier]?.[provider] : undefined
  if (!tier || !row) return null
  const resolvesTo = isFamilyAlias(row.model) ? newestListedOf(row.model) : undefined
  const measuredOn = grid?.kinds[kind]?.evidence?.[provider]?.measuredOn
  return { tier, model: row.model, effort: row.effort, ...(resolvesTo ? { resolvesTo } : {}), ...(measuredOn ? { measuredOn } : {}) }
}

/**
 * Whether a measured candidate is the entry the grid has. An alias entry is the same entry only for its family at its effort **and** only when the
 * version measured is the one the alias gives today: Claude Code resolves an alias to the newest version of the family, so a result on an older one
 * says nothing of the entry as it runs. A pinned version or a model of another vendor is the same entry when it is the same model.
 */
function isCurrentEntry(current: NonNullable<Proposal['current']>, name: GridName, model: string, effort: string): boolean {
  if (current.effort !== effort) return false
  if (isFamilyAlias(current.model)) return name.family === current.model && name.measuredOn !== undefined && name.measuredOn === current.resolvesTo
  return versionKey(current.model) === versionKey(model)
}

function propose(kind: TaskKind, allRecords: LedgerRecord[], grid: GridSnapshot | null): Proposal | null {
  const records = allRecords.filter(counts)
  const complete = completeTasks(records, kind)
  const useComplete = complete.tasks > 0
  const rows = useComplete ? complete.rows : records.filter((record) => record.kind === kind)
  const tasks = useComplete ? complete.tasks : new Set(rows.map((record) => record.ticket)).size
  if (rows.length === 0) return null
  const stats = candidatesOf(rows)
    .map((candidate) => statsOf(candidate, rows))
    .filter((stat) => stat.attempts > 0)
  if (stats.length === 0) return null
  // The report says so when the candidates are not compared on the same tasks: a rate over three tasks next to a rate over five is not a comparison.
  const attemptedTasks = new Set(records.filter((record) => record.kind === kind && isAttemptRecord(record)).map((record) => record.ticket)).size
  const unlike = [
    ...(complete.left.length > 0 ? [`Left out of the comparison, no attempt of this kind: ${complete.left.join(', ')}`] : []),
    ...(stats.length > 1 && !useComplete ? ['Not like for like: no task of this kind was attempted by every candidate, so the candidates are compared on different tasks'] : []),
    ...(stats.length > 1 && useComplete && tasks < attemptedTasks ? [`Compared on the ${tasks} of ${attemptedTasks} task(s) of this kind that every candidate attempted`] : [])
  ]
  const rule = `the cheapest candidate within ${SCORE_MARGIN * 100} points of the best pass rate at no more than ${COST_RATIO * 100}% of its cost per passed task, compared inside this bench only`
  const evidence = stats.map((stat) => ({
    candidate: stat.candidate,
    passRate: stat.passRate,
    costPerPassedUsd: stat.costPerPassed ? text(stat.costPerPassed) : null,
    wallClockPerPassedMs: stat.wallClockPerPassedMs,
    attempts: stat.attempts,
    passed: stat.passed,
    regraded: stat.regraded
  }))
  // A candidate whose cost is unknown is not proposed on its cost: it has none to compare.
  const scored = stats.filter((stat) => stat.passRate !== null && stat.passed > 0 && stat.costPerPassed !== null)
  const separated = separates(stats)
  const base = {
    id: '',
    kind,
    rule,
    sampleSize: tasks,
    confidence: (tasks >= SMALL_SAMPLE && separated ? 'ok' : 'low') as 'ok' | 'low',
    separates: separated,
    completeTasks: useComplete,
    evidence
  }
  if (scored.length === 0)
    return { ...base, id: `${kind}:none`, current: currentOf(kind, grid, stats[0].provider), proposed: null, unchanged: false, reason: 'no candidate passed a task of this kind: nothing to propose' }

  const best = [...scored].sort((a, b) => (b.passRate as number) - (a.passRate as number) || compare(a.costPerPassed as Usd, b.costPerPassed as Usd))[0]
  const ceiling = scale(best.costPerPassed as Usd, String(COST_RATIO))
  const eligible = scored.filter((stat) => (stat.passRate as number) >= (best.passRate as number) - SCORE_MARGIN - 1e-9 && (stat === best || compare(stat.costPerPassed as Usd, ceiling) <= 0))
  const chosen = [...eligible].sort((a, b) => compare(a.costPerPassed as Usd, b.costPerPassed as Usd) || (b.passRate as number) - (a.passRate as number))[0]
  const name = gridNameOf(chosen)
  const current = currentOf(kind, grid, chosen.provider)
  const unchanged = current !== null && isCurrentEntry(current, name, chosen.model, chosen.effort)
  const reason =
    chosen === best
      ? `${chosen.candidate} has the best pass rate (${Math.round((chosen.passRate as number) * 100)}%) and no candidate within ${SCORE_MARGIN * 100} points costs half as much per passed task`
      : `${chosen.candidate} passes ${Math.round((chosen.passRate as number) * 100)}% against ${Math.round((best.passRate as number) * 100)}% for ${best.candidate}, at ${display(chosen.costPerPassed as Usd)} per passed task against ${display(best.costPerPassed as Usd)}`
  // An alias entry of the grid runs the version it resolves today: a result on another version is not a result for that entry, and it is said so.
  const aliasNote =
    current !== null && current.effort === chosen.effort && isFamilyAlias(current.model) && name.family === current.model && !unchanged
      ? current.resolvesTo === undefined
        ? [
            `The grid names the alias ${current.model}, and no version of the family is known as the newest one: the version measured (${name.measuredOn ?? 'unknown'}) cannot be said to be what the alias gives`
          ]
        : [
            `The grid names the alias ${current.model}, which gives ${current.resolvesTo} today, and this bench measured ${name.measuredOn ?? 'an unknown version'}: it is not a result for the entry as it runs`
          ]
      : []
  const evidenceNote =
    unchanged && current?.measuredOn !== undefined && name.measuredOn !== undefined && current.measuredOn !== name.measuredOn
      ? [`The evidence the grid holds for this entry was measured on ${current.measuredOn}, this bench measured ${name.measuredOn}`]
      : []
  return {
    ...base,
    id: `${kind}:${name.model}@${chosen.effort}`,
    current,
    proposed: { provider: chosen.provider, model: name.model, effort: chosen.effort, ...(name.measuredOn ? { measuredOn: name.measuredOn } : {}) },
    unchanged,
    reason: `${[reason, ...aliasNote, ...evidenceNote, ...(tasks < SMALL_SAMPLE ? [`Small sample: ${tasks} task(s) of this kind`] : []), ...unlike, ...(separated ? [] : [NOT_SEPARATED])].map((sentence) => sentence.replace(/\.$/, '')).join('. ')}.`
  }
}

export function buildProposals(benchId: string, records: LedgerRecord[], grid: GridSnapshot | null, generatedAt = new Date().toISOString()): ProposalsFile {
  const kinds = [...new Set(records.map((record) => record.kind))].sort()
  const proposals = kinds.map((kind) => propose(kind, records, grid)).filter((proposal): proposal is Proposal => proposal !== null)
  return {
    schema: 1,
    benchId,
    generatedAt,
    applied: false,
    note: 'Evidence for a person to read. Nothing applies these proposals: not the bench, not `sf agents routing`. A change to the grid is made by hand, in its own ticket, with this file as its evidence.',
    proposals
  }
}

/** The passes of a candidate, with how many of them the scope rule gave (`regrade.ts`): a count that includes regraded passes always says so. */
const passedOf = (stat: Pick<CandidateStats, 'passed' | 'regraded'>): string => (stat.regraded > 0 ? `${stat.passed} (${stat.regraded} regraded)` : String(stat.passed))

/** The cost per passed task of a candidate: "no pass" without a pass, "unknown" when an attempt reported no cost. Never $0. */
const costPassedCell = (stat: Pick<CandidateStats, 'passed' | 'costPerPassed'>): string => (stat.costPerPassed ? display(stat.costPerPassed) : stat.passed > 0 ? 'unknown' : 'no pass')

const percent = (value: number | null): string => (value === null ? 'n/a' : `${Math.round(value * 100)}%`)
const seconds = (ms: number | null): string => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(0)} s`)

/**
 * What the measured pass rates allow the report to say about why the candidates are not told apart. Only what follows from the rates: that every candidate
 * passes most of them is said when the lowest rate is high, that hardly any does when the highest is low, and nothing about how easy the work is otherwise.
 */
export function whatTheRatesSay(attempted: readonly CandidateStats[]): string {
  const rates = attempted.map((stat) => stat.passRate).filter((rate): rate is number => rate !== null)
  if (rates.length === 0) return 'No candidate has an attempt, so nothing is ranked.'
  const lowest = Math.min(...rates)
  const highest = Math.max(...rates)
  if (lowest === 1) return 'Every candidate passes all of these tasks, so the report ranks the candidates by what they cost on work all of them do.'
  if (lowest >= 0.8) return `Every candidate passes at least ${percent(lowest)} of these tasks, so the report ranks the candidates by what they cost on work all of them mostly do.`
  if (highest <= 0.2)
    return `No candidate passes more than ${percent(highest)} of these tasks: the sample tells the candidates apart on neither quality nor cost per passed task, and a ranking by cost rests on a handful of passes at most.`
  return `The pass rates run from ${percent(lowest)} to ${percent(highest)} on a sample too small to tell them apart, so the report ranks the candidates by what they cost on it.`
}

/** The efforts of a model, lowest first: the order the side-by-side table reads in. An effort this list does not know follows the others, by name. */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const effortRank = (effort: string): number => {
  const rank = EFFORT_ORDER.indexOf(effort)
  return rank < 0 ? EFFORT_ORDER.length : rank
}

export interface ModelEfforts {
  provider: string
  model: string
  /** One entry per effort the model ran at, from the lowest effort to the highest. */
  efforts: CandidateStats[]
}

/** The models that ran at two efforts or more, each with its candidates side by side: a model that ran at one effort has nothing to set against itself. */
export function effortsByModel(stats: readonly CandidateStats[]): ModelEfforts[] {
  const groups = new Map<string, ModelEfforts>()
  for (const stat of stats) {
    const key = `${stat.provider}/${stat.model}`
    const group = groups.get(key) ?? { provider: stat.provider, model: stat.model, efforts: [] }
    group.efforts.push(stat)
    groups.set(key, group)
  }
  return [...groups.values()]
    .map((group) => ({ ...group, efforts: [...group.efforts].sort((a, b) => effortRank(a.effort) - effortRank(b.effort) || a.effort.localeCompare(b.effort)) }))
    .filter((group) => group.efforts.length > 1)
}

const joined = (items: readonly string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items.join(''))

/**
 * What the numbers of one model at several efforts allow the report to say: the best pass rate, the cheapest cost per passed task, and whether the efforts
 * are told apart on quality at all (some effort whose 95% interval lies wholly below the best one's). Nothing about which effort to pick: that is a decision.
 */
export function whatTheEffortsSay(efforts: readonly CandidateStats[]): string {
  const attempted = efforts.filter((stat) => stat.attempts > 0)
  if (attempted.length < 2) return 'Fewer than two of these efforts have an attempt, so there is nothing to set side by side.'
  const sentences: string[] = []
  // Like for like means the same tasks, not the same number of them: two efforts that each attempted three tasks, not the same three, are not over one sample.
  const sets = new Set(attempted.map((stat) => stat.tickets.join(',')))
  if (sets.size > 1) {
    const everyone = attempted.map((stat) => stat.tickets).reduce((common, tickets) => common.filter((ticket) => tickets.includes(ticket)))
    sentences.push(
      `The efforts did not attempt the same tasks (${attempted.map((stat) => `${stat.effort}: ${stat.attempts}`).join(', ')}; ${everyone.length} in common), so their rates are not over the same sample: read them with care.`
    )
  }
  const best = Math.max(...attempted.map((stat) => stat.passRate as number))
  const top = attempted.filter((stat) => stat.passRate === best).map((stat) => stat.effort)
  sentences.push(top.length === attempted.length ? `Every effort has the same pass rate, ${percent(best)}.` : `The best pass rate, ${percent(best)}, is that of ${joined(top)}.`)
  // A cost per passed task needs a pass and a cost for every attempt: an attempt that reported none has an unknown cost, which is never $0.
  const unknown = attempted.filter((stat) => stat.unpricedAttempts > 0)
  const priced = attempted.filter((stat): stat is CandidateStats & { costPerPassed: Usd } => stat.costPerPassed !== null && stat.unpricedAttempts === 0)
  if (unknown.length > 0) sentences.push(`The cost of ${joined(unknown.map((stat) => stat.effort))} is unknown (an attempt reported none), and it is not counted as $0.`)
  if (priced.length === 0) {
    if (unknown.length === 0) sentences.push('No effort passed a task, so none has a cost per passed task.')
  } else {
    const lowest = priced.reduce((least, stat) => (compare(stat.costPerPassed, least) < 0 ? stat.costPerPassed : least), priced[0].costPerPassed)
    const tied = priced.filter((stat) => compare(stat.costPerPassed, lowest) === 0).map((stat) => stat.effort)
    sentences.push(`The lowest cost per passed task is ${joined(tied.map((effort) => `${effort}'s`))}, ${display(lowest)}${tied.length > 1 ? ' (a tie)' : ''}.`)
  }
  const apart = separates([...attempted])
  sentences.push(
    apart
      ? 'At least one effort lies wholly below the best one on its 95% interval: the sample tells these efforts apart on quality.'
      : `No effort lies wholly below the best one on its 95% interval: this sample does not tell the efforts apart on quality${priced.length > 0 ? ', and the cheapest one is only the cheapest' : ''}.`
  )
  return sentences.join(' ')
}

/** One run in a line of the report: its id, the bench it comes from when the report merges several, how it ended and what it cost. */
const describeRun = (record: LedgerRecord): string => {
  const verdict = verdictOf(record.grade)
  const outcome = record.status === 'graded' ? (verdict?.regraded ? 'graded as failed, counted as passed by the scope rule' : verdict?.passed ? 'graded as passed' : 'graded as failed') : record.status
  return `${record.runId}${record.fromBench ? ` of ${record.fromBench}` : ''}, ${outcome}${record.cost ? `, ${display(usd(record.cost.estimateUsd))}` : ''}`
}

export interface ReportInput {
  benchId: string
  records: LedgerRecord[]
  budgetUsd: string
  /** Everything spent on this computer for this ticket, this bench included: what the budget is checked against. */
  spentUsd: string
  /** What this bench spent. */
  spentThisBenchUsd?: string
  stoppedReason: string | null
  grid: GridSnapshot | null
  generatedAt?: string
  /** The benches this report merges (`merge.ts`), when it merges several: the runs of `records` that are not measurements carry `setAside`. */
  benches?: string[]
  /** How each of those benches ended, in the order they were started: every stopped reason is printed, not only the last bench's. */
  benchStates?: BenchState[]
  /** What replays the cells that no valid run measured, when there are some (`replayCommand`). */
  replay?: string | null
}

export interface BenchState {
  name: string
  shell: string | null
  stoppedReason: string | null
  /** False when the bench has no summary: nothing says whether it ran to its end. */
  summarised: boolean
}

export function buildReport(input: ReportInput): { markdown: string; proposals: ProposalsFile } {
  const { records } = input
  const proposals = buildProposals(input.benchId, records, input.grid, input.generatedAt)
  const candidates = candidatesOf(records)
  const stats = candidates.map((candidate) => statsOf(candidate, records))
  const lines: string[] = []
  lines.push(`# Replay bench ${input.benchId}`, '')
  if (input.benches && input.benches.length > 0)
    lines.push(
      `- **Merged from ${input.benches.length} bench(es)**: ${input.benches.join(', ')}. Their ledgers are untouched. Each cell (one task on one candidate) is measured once, by its first valid run; a run that is not a measurement (a refused edit, a prompt that changed since, a second run of a cell) is listed below with its reason, and its cost is counted.`
    )
  lines.push(
    `- Spent: **${display(usd(input.spentThisBenchUsd ?? input.spentUsd))}** in ${input.benches ? 'these benches (the runs set aside and the probes included)' : 'this bench'}; **${display(usd(input.spentUsd))}** in all on this computer for this ticket (pilots included), against a ${display(usd(input.budgetUsd))} lifetime budget. These amounts are \`total_cost_usd\` of Claude Code, an **estimate at list price**, not a bill: the runs use the subscription login. A run that reported no credible cost is counted at its cap.`
  )
  const measured = records.filter(counts)
  const setAside = records.filter((record) => !counts(record))
  const count = (status: string): number => measured.filter((record) => record.status === status).length
  const infrastructure = measured.filter((record) => INFRASTRUCTURE_STATUSES.includes(record.status)).length
  const unrun = measured.filter((record) => record.status === 'skipped-budget' || record.status === 'skipped-stopped')
  // A cell is one task on one candidate: two benches that both skipped it leave one cell to run, not two.
  const notRunCells = new Map<string, LedgerRecord[]>()
  for (const record of unrun) notRunCells.set(`${record.ticket} ${record.candidate.id}`, [...(notRunCells.get(`${record.ticket} ${record.candidate.id}`) ?? []), record])
  const notRun = notRunCells.size
  lines.push(
    `- Runs: ${input.benches ? records.length - unrun.length : records.length} ${input.benches ? 'made' : 'planned'}, ${count('graded')} graded, ${count('cut-off')} cut off (a failed attempt, cost counted), ${infrastructure} lost to an infrastructure error (left out of the rates, cost counted), ${setAside.length ? `${setAside.length} set aside (not measurements of their candidate, cost counted), ` : ''}${notRun} not run${input.benches ? ' (cells that no bench ran, and that no run measures)' : ''}.`
  )
  if (input.stoppedReason) lines.push(`- **Stopped early**: ${input.stoppedReason}`)
  // Every bench says how it ended: a merged report that kept only the last one would hide the reason a first bench stopped.
  for (const state of input.benchStates ?? [])
    lines.push(
      `- Bench ${state.name}${state.shell ? ` (shell ${state.shell})` : ''}: ${state.stoppedReason ? `**stopped early**: ${state.stoppedReason}` : state.summarised ? 'ran to its end' : 'no summary: nothing says whether it ran to its end'}`
    )
  const versions = [...new Set(records.map((record) => record.cliVersion).filter(Boolean))]
  if (versions.length) lines.push(`- Claude Code: ${versions.join(', ')}`)
  lines.push('', '## How to read it', '')
  lines.push(
    'The number that matters is the **cost per passed task**: everything the candidate spent on all its measured runs, failures included, divided by the tasks it passed. A cheap candidate that fails often is not cheap. Wall-clock time per passed task sits beside it. Cost per attempt is shown only to read the first against. The money of a run set aside (it measured the session, not the model) is in the **Set aside** column and in **Spent**, which is all the candidate cost; it is in neither the cost per passed task nor the proposals, which use the same basis. A run whose edit the host refused (`edit-refused`) is treated alike, in a single bench as in a merge: its money is in **Spent** and in neither of the two.',
    ''
  )
  lines.push('## Candidates', '')
  lines.push(
    '| Candidate | Answered by | Attempts (graded + cut off) | Passed | Pass rate (95% interval) | Spent in all (estimate) | Set aside | Cost per passed task | Per attempt | Wall-clock per passed | Median run |'
  )
  lines.push('| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const stat of stats) {
    const interval = stat.interval ? ` (${percent(stat.interval[0])} to ${percent(stat.interval[1])})` : ''
    lines.push(
      `| ${stat.candidate} | ${stat.answeredModels.join(', ') || 'n/a'} | ${stat.attempts}${stat.cutOff ? ` (${stat.cutOff} cut off)` : ''} | ${passedOf(stat)} | ${percent(stat.passRate)}${interval} | ${display(stat.spent)} | ${stat.setAside > 0 ? `${display(stat.setAsideSpent)} (${stat.setAside} run${stat.setAside === 1 ? '' : 's'})` : 'none'} | ${costPassedCell(stat)} | ${stat.costPerAttempt ? display(stat.costPerAttempt) : 'n/a'} | ${seconds(stat.wallClockPerPassedMs)} | ${seconds(stat.medianWallClockMs)} |`
    )
  }
  const kinds = [...new Set(records.map((record) => record.kind))].sort()
  for (const kind of kinds) {
    const inKind = records.filter((record) => record.kind === kind)
    lines.push('', `### ${kind}`, '', '| Candidate | Attempts | Passed | Pass rate | Cost per passed task | Wall-clock per passed |', '| --- | ---: | ---: | ---: | ---: | ---: |')
    for (const candidate of candidates) {
      const stat = statsOf(candidate, inKind)
      lines.push(`| ${candidate} | ${stat.attempts} | ${passedOf(stat)} | ${percent(stat.passRate)} | ${costPassedCell(stat)} | ${seconds(stat.wallClockPerPassedMs)} |`)
    }
  }
  // A model that ran at several efforts: its efforts side by side, over everything it attempted (the per-kind tables above hold each candidate by kind).
  // Only what was attempted: an effort whose runs were all skipped or lost has nothing to set against another, and measures nothing.
  const models = effortsByModel(stats.filter((stat) => stat.attempts > 0))
  if (models.length > 0) {
    lines.push(
      '',
      '## Efforts of one model, side by side',
      '',
      'Each table sets the efforts one model ran at against each other, from the lowest to the highest, on the tasks it attempted at each: the pass rate, what a passed task cost (the money of every measured run of the effort, failures included, over the tasks it passed) and the wall-clock time per passed task. Whether an effort is worth its price is for a person to say; the sentence under each table says only what its numbers support.'
    )
    for (const group of models) {
      lines.push('', `### ${group.provider} / ${group.model}`, '')
      lines.push(
        '| Effort | Attempts | Passed | Pass rate (95% interval) | Cost per passed task | Per attempt | Wall-clock per passed | Median run |',
        '| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |'
      )
      for (const stat of group.efforts) {
        const interval = stat.interval ? ` (${percent(stat.interval[0])} to ${percent(stat.interval[1])})` : ''
        lines.push(
          `| ${stat.effort} | ${stat.attempts}${stat.cutOff ? ` (${stat.cutOff} cut off)` : ''} | ${passedOf(stat)} | ${percent(stat.passRate)}${interval} | ${costPassedCell(stat)} | ${stat.costPerAttempt ? display(stat.costPerAttempt) : 'n/a'} | ${seconds(stat.wallClockPerPassedMs)} | ${seconds(stat.medianWallClockMs)} |`
        )
      }
      lines.push('', whatTheEffortsSay(group.efforts))
    }
  }
  const tickets = [...new Set(records.map((record) => record.ticket))].sort((a, b) => a - b)
  lines.push('', '## Task by task', '', `| Task | ${candidates.join(' | ')} |`, `| --- | ${candidates.map(() => '---').join(' | ')} |`)
  for (const ticket of tickets) {
    const cells = candidates.map((candidate) => {
      // The measurement of the cell when there is one; otherwise the run that stands in its place, say why it does not count.
      const cell = records.filter((record) => record.ticket === ticket && record.candidate.id === candidate)
      const row = cell.find((record) => counts(record) && (record.status === 'graded' || record.status === 'cut-off')) ?? cell.find(counts) ?? cell[0]
      if (!row) return 'n/a'
      if (!counts(row)) return `set aside (${row.status})`
      if (row.status === 'graded') {
        const verdict = verdictOf(row.grade)
        return `${verdict?.regraded ? 'pass (regraded; the ledger says FAIL)' : verdict?.passed ? 'pass' : 'FAIL'}${row.cost ? ` ${display(usd(row.cost.estimateUsd))}` : ''}`
      }
      if (row.status === 'cut-off') return `cut off (FAIL)${row.cost ? ` ${display(usd(row.cost.estimateUsd))}` : ''}`
      return row.status
    })
    lines.push(`| #${ticket} | ${cells.join(' | ')} |`)
  }
  // The scope rule (`regrade.ts`): the runs it changed, and the extra work each candidate did, which explains part of what it cost.
  const changedRuns = measured.filter((record) => record.status === 'graded' && verdictOf(record.grade)?.regraded)
  lines.push(
    '',
    '## Extra work and the scope rule',
    '',
    'A change to **documentation** (`docs/**`, Markdown outside agent instructions and skills) or to a **test** (a spec, `tests/**`) outside the files a task concerns is **extra work**: it is never carried into the graded tree and never run, and it does not fail a run. A change to **any other file** outside the scope (source, configuration, an instruction, a skill, a template of `scaffolds/`, a dependency), a link, or a file the grading refused to carry still fails it. The rule is the same for every candidate and every task. It is applied here, to the grade each ledger recorded, and **no ledger is rewritten**: a run whose verdict changed shows both, and a run is regraded to a pass only when every other required check passed (the graded tests, the mirrors, the type check; lint is advisory).',
    '',
    '| Candidate | Graded runs | Docs updated | Specs or tests written | Verdicts changed by the rule |',
    '| --- | ---: | ---: | ---: | ---: |'
  )
  for (const stat of stats) lines.push(`| ${stat.candidate} | ${stat.graded} | ${stat.docsUpdated} | ${stat.testsWritten} | ${stat.regraded} |`)
  lines.push('', 'The columns count runs: a run that updated three docs counts once. The extra work is part of what a candidate spent, and the cost per passed task above includes it.')
  if (changedRuns.length === 0) lines.push('', 'The rule changed no verdict in this report.')
  else {
    lines.push('', `The rule changed ${changedRuns.length} verdict(s), each from a fail to a pass:`, '')
    for (const record of changedRuns) {
      const extra = verdictOf(record.grade)?.extra ?? { docs: [], tests: [] }
      const touched = [
        ...(extra.docs.length ? [`docs ${extra.docs.map((path) => span(path)).join(', ')}`] : []),
        ...(extra.tests.length ? [`tests ${extra.tests.map((path) => span(path)).join(', ')}`] : [])
      ]
      lines.push(
        `- #${record.ticket} on ${record.candidate.id} (${record.runId}${record.fromBench ? ` of ${record.fromBench}` : ''}): the ledger holds FAIL on the scope check, counted as a pass; extra work: ${touched.join('; ')}.`
      )
    }
  }
  if (notRun > 0) {
    lines.push('', '## Not run', '')
    const cells = [...notRunCells.values()]
    for (const cell of cells.slice(0, 40))
      lines.push(
        `- #${cell[0].ticket} on ${cell[0].candidate.id}${
          cell.some((record) => record.fromBench)
            ? ` (${cell
                .map((record) => record.fromBench)
                .filter(Boolean)
                .join(', ')})`
            : ''
        }: ${prose(cell[0].reason ?? cell[0].status)}`
      )
    if (cells.length > 40) lines.push(`- and ${cells.length - 40} more, all in the ledger`)
  }
  // What the grading flagged: a verdict that disagreed with itself (a failure), or a diff that adds what a forgery needs (a pass or a fail it asks to be read).
  const flagged = measured.filter((record) => (record.grade?.suspect?.length ?? 0) > 0)
  if (flagged.length) {
    lines.push('', '## To read by hand (flagged by the grading)', '')
    lines.push(
      'A flag never changes a pass or a fail by itself: a verdict that contradicts its own summary is already a failure, and a diff that adds an inspector, an exit hook, a child process or a file write is only listed for a person to read before the row is trusted.',
      ''
    )
    for (const record of flagged) {
      const verdict = verdictOf(record.grade)
      lines.push(
        `- #${record.ticket} on ${record.candidate.id} (${verdict?.regraded ? 'passed by the scope rule, failed in the ledger' : verdict?.passed ? 'passed' : 'failed'}): ${(record.grade?.suspect ?? []).map((flag) => prose(flag, 400)).join(' | ')}`
      )
    }
  }
  // Every pass is read by hand: nothing inside one node process proves that the code under test left the results of its own tests alone (see recheck.ts).
  const passes = measured.filter((record) => record.status === 'graded' && verdictOf(record.grade)?.passed)
  if (passes.length) {
    lines.push(
      '',
      '## Every pass, to read by hand',
      '',
      'The tests of a task run in the same process as the code the model wrote. The grading removes the routes a forgery used, reads each pass a second time in a fresh process and runs a spec that cannot pass, but none of that proves the code left its own results alone. **A pass is a pass once its diff has been read.** Each diff below is what the model changed, against the file it started from.',
      ''
    )
    for (const record of passes) {
      lines.push(`### #${record.ticket} on ${record.candidate.id}${verdictOf(record.grade)?.regraded ? ' (regraded: the ledger holds a fail on the scope check)' : ''}`, '')
      lines.push(...diffOf(record))
    }
  }
  // A fail counts against a model once its reason is read, and the corpus can be what failed it: the replay of 2026-12-24 failed #920 on a model that read `gh issue view --json state`
  // as the JSON the real `gh` prints, where the stand-in of the graded tests answered a bare word the prompt never mentioned. Nothing but the reason shows that, so it is printed.
  const fails = measured.filter((record) => record.status === 'graded' && record.grade !== null && record.grade !== undefined && !verdictOf(record.grade)?.passed)
  if (fails.length) {
    lines.push(
      '',
      '## Every fail, to read before it counts against a model',
      '',
      `A fail is held against a candidate only once its reason has been read: the tests that failed, and whether the prompt gave a correct solution every means to pass. A stand-in of the tests that answers otherwise than the real tool, or an expectation the prompt never states, fails a correct solution and says nothing of the model (#920 failed a model that parsed the JSON the real \`gh\` prints, because the stand-in of the tests answered a bare word the prompt never mentioned). The cure is a revised prompt (\`promptRevision\` of the task): the merge then sets this run aside and the cell is replayed. Until a fail is read, the rates above count it as it stands.`,
      ''
    )
    for (const record of fails) {
      lines.push(`### #${record.ticket} on ${record.candidate.id}`, '')
      const notes = (record.grade?.notes ?? []).slice(0, 10).map((note) => note.replace(/\s+/g, ' ').trim().slice(0, 500))
      lines.push(...(notes.length ? fenced('text', notes.join('\n')) : ['_The grading wrote no note: read the transcript of the run._']), '')
      lines.push(...diffOf(record))
    }
  }
  const cutOffRuns = measured.filter((record) => record.status === 'cut-off')
  if (cutOffRuns.length) {
    lines.push('', '## Cut-off runs (failed attempts, counted against the candidate)', '')
    for (const record of cutOffRuns) lines.push(`- #${record.ticket} on ${record.candidate.id}: ${prose(record.reason ?? 'cut off')}`)
  }
  const troubles = measured.filter((record) => [...INFRASTRUCTURE_STATUSES, 'invalid-model'].includes(record.status))
  if (troubles.length) {
    lines.push('', '## Runs lost to an infrastructure error or an interruption (left out of the rates, cost counted)', '')
    for (const record of troubles) lines.push(`- #${record.ticket} on ${record.candidate.id}: ${record.status}: ${prose(record.reason ?? '')}`)
  }
  if (setAside.length) {
    lines.push('', '## Runs set aside (not measurements of their candidate: out of the rates, cost counted)', '')
    for (const record of setAside) lines.push(`- #${record.ticket} on ${record.candidate.id} (${describeRun(record)}): ${prose(record.setAside ?? '', 900)}`)
  }
  // A run set aside after the host refused a write, whose cell another bench measured since: the two are read side by side, because a refusal must never be the way
  // a failed run was exchanged for a second draw. A first run that was graded as failed, or that wrote what the task needs before the refusal, shows here too.
  const replayed = setAside.filter((record) => record.replayedBy !== undefined)
  if (replayed.length) {
    lines.push('', '## Cells replayed after a refused write (first run and replay, side by side)', '')
    lines.push(
      'The first run of each of these cells was set aside and the host had refused a write in it. The cell is measured by the replay. Read the first run against it: a first run that was graded, or that wrote a file the task needs before it was refused, is a draw that is not counted.',
      ''
    )
    for (const record of replayed) {
      const replay = records.find((other) => other.runId === record.replayedBy)
      lines.push(
        `- #${record.ticket} on ${record.candidate.id}: first run ${describeRun(record)}, the host refused ${(record.refusalSeen ?? [])
          .slice(0, 10)
          .map((path) => span(path))
          .join(', ')}; replayed by ${replay ? describeRun(replay) : record.replayedBy}.`
      )
    }
  }
  if (input.replay)
    lines.push(
      '',
      '## To replay',
      '',
      'Cells that no valid run measures. This command runs those tasks only, and the report of the two benches merges them (`npm run bench -- report <first bench> <second bench> --out <folder>`):',
      '',
      '```',
      input.replay,
      '```'
    )
  lines.push('', '## Proposals', '', 'Written to `proposals.json`. **Nothing applies them.**', '')
  if (proposals.proposals.length === 0) lines.push('No candidate passed a task: nothing to propose.')
  for (const proposal of proposals.proposals) {
    const { current, proposed } = proposal
    const now = current
      ? `${current.model} at ${current.effort} (tier ${current.tier}${current.resolvesTo ? `, the alias gives ${current.resolvesTo}` : ''}${current.measuredOn ? `, its evidence measured on ${current.measuredOn}` : ''})`
      : 'unknown'
    const named = proposed ? `${proposed.model} at ${proposed.effort}${proposed.measuredOn ? `, measured on ${proposed.measuredOn}` : ''}` : 'none'
    lines.push(`- **${proposal.kind}**: ${named}${proposal.unchanged ? ' (what the grid has)' : ''}; the grid has ${now}. ${proposal.reason}`)
  }
  const attempted = stats.filter((stat) => stat.attempts > 0)
  const measuredTasks = new Set(measured.filter((record) => record.status === 'graded' || record.status === 'cut-off').map((record) => record.ticket)).size
  const notSeparated =
    attempted.length > 1 && !separates(attempted)
      ? [
          `- **The corpus does not separate the candidates on quality.** On the ${measuredTasks} task(s) that were measured validly the pass rates are ${attempted.map((stat) => `${stat.candidate} ${percent(stat.passRate)}`).join(', ')}, and each one lies within the interval of the best. ${whatTheRatesSay(attempted)} It does not show that the cheapest one does hard work (a feature across many files, a design, a review, another codebase) as well as the dearest, and no proposal above says so.`
        ]
      : []
  // What the kinds and the efforts of this report let it say: the default is the corpus of scoped edits and bug fixes with one effort per candidate, which measures neither build work nor effort.
  const featureTasks = new Set(measured.filter((record) => record.kind === 'multi-file-feature' && isAttemptRecord(record)).map((record) => record.ticket)).size
  const kindsLimit =
    featureTasks === 0 && models.length === 0
      ? '- **Two kinds, one effort per candidate.** The corpus has scoped edits and bug fixes of one project. **Build tasks (multi-file features, tests) are not measured, and neither is the effect of the effort setting**: each candidate runs at one effort. The report says nothing about planning, review, long features or other codebases, and nothing about which effort a model should use.'
      : `- **${models.length > 0 ? 'Some candidates run at several efforts' : 'One effort per candidate'}, a few kinds of task of one project.** ${
          featureTasks > 0
            ? `Build tasks are measured by ${featureTasks} multi-file feature task(s) only, a handful, and tests are not measured`
            : 'Build tasks (multi-file features, tests) are not measured'
        }${
          models.length > 0
            ? `; the effect of the effort setting is measured only for ${joined(models.map((group) => group.model))}, on the tasks of this report`
            : ', and neither is the effect of the effort setting: each candidate runs at one effort'
        }. The report says nothing about planning, review, long features or other codebases, and nothing about which effort a model should use: it sets the numbers side by side and leaves the choice to a person.`
  lines.push(
    '',
    '## Limits',
    '',
    ...notSeparated,
    `- **Small sample.** The corpus holds ${tickets.length} task(s) in this run${setAside.length > 0 ? `, ${measuredTasks} of them measured validly` : ''}, with one trial per task and candidate (one cell per task and model). A cell is one draw of a model that does not answer the same way twice: differences of a few points are noise; the intervals above show how wide it is.`,
    '- **Tickets this repository fixed may be known to the models.** A model that has seen the fix scores above its real skill on them.',
    '- **Estimates, not bills.** `total_cost_usd` is computed by the client at list price. A subscription is not billed per token, and the estimate can drift from the price lists. A run whose reported cost does not match its tokens is counted at its cap.',
    kindsLimit,
    '- **Cut-off runs count as failures.** A run that reached its deadline, its cost cap or its turn limit is a failed attempt with its cost; only an infrastructure error (a refused edit of a file the task needs included) or a run set aside is left out of the rates.',
    "- **A pass is a pass once its diff is read, and a fail counts against a model once its reason is read.** The report prints each pass with its diff, and each fail with the notes of its grading and its diff: read them before holding a fail against a model. A fail can be the corpus's: a stand-in of the tests that answers otherwise than the real tool, or an expectation or a limit the prompt never states, fails a correct solution (#920 failed a model that parsed the JSON the real `gh` prints, where the stand-in answered a bare word the prompt never mentioned; #914 failed one on a file the prompt never said was out of scope). That cell does not measure the model: the task's prompt is revised, the merge sets the run aside, and the cell is replayed.",
    `- **The scope rule was changed after runs were seen.** The first reading failed a run for any file outside the files its task concerns. Opus 5.6 then failed 4 of its first 5 runs of the hard tasks (#1445 and #1152, bench 20261224T130018-13d5) while its graded tests passed every time: the only failing check was the scope, for the documentation of the command it changed (\`docs/cli/*.md\`, \`docs/fr/cli/*.md\`) and a test script (\`tests/docker/update-previous-release.ts\`). The prompt never excludes them (it says "change only what the ticket needs") and a careful maintainer of this repository updates the docs with the behaviour, so a model that does more of the asked job must not fail for it. Documentation and tests outside the scope are now extra work and do not fail a run; any other file outside it still does. The rule was written after those runs were seen, to fit their failure, and it applies to every candidate and every task, the first calibration's included; it is applied when a report is made and the ledger is never rewritten, so each run it changed is named above with both verdicts. ${changedRuns.length} run(s) of this report changed verdict. A ledger written before the grading recorded a link outside the scope as rejected holds it as a bare path, so for those older ledgers the rule cannot tell a link named like a page of documentation from the page.`,
    '- **A proposal is not a decision.** It compares candidates inside this bench only, with the rule of the grid; a person weighs it against the grid before any change.',
    ''
  )
  return { markdown: lines.join('\n'), proposals }
}
