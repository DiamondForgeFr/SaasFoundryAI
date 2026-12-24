import { agentsWith, agentSuggestion, capabilityLimitation, findAgentProfile, getAgentProfile, hasCapability, type RoutingProvider } from './agent-registry'
import { adjustConfigIssues, type RoutingAdjustConfig } from './routing-adjust-config'
import { familyOf, isFamilyAlias, plainlyOfFamily, sameFamily } from './model-versions'
import gridData from './routing-grid.json'
import { createExecutionCandidateId } from '../execution/catalogue'
import type { NormalizedEffort } from '../execution/types'

export type { RoutingProvider }

/** The delegated task kinds of FR-AEX-008, in display order. */
export const TASK_KINDS = ['exploration', 'scoped-edit', 'bug-fix', 'multi-file-feature', 'tests', 'review', 'planning', 'terminal-ci', 'prose'] as const
export type TaskKind = (typeof TASK_KINDS)[number]

/** Coding agents the grid has candidates for (their profile declares `capabilities.routing`); other declared agents get no route. */
export const ROUTING_PROVIDERS: readonly RoutingProvider[] = Object.freeze(agentsWith('routing'))

export const ROUTING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type RoutingEffort = (typeof ROUTING_EFFORTS)[number] & NormalizedEffort

/**
 * The efforts each host can write in a subagent file (#929), as its profile declares them: Claude Code's `effort`
 * frontmatter has no `minimal` or `ultra`, Codex's `model_reasoning_effort` has no `minimal` on current models.
 */
export const PROVIDER_EFFORTS: Readonly<Record<RoutingProvider, readonly RoutingEffort[]>> = Object.freeze(
  Object.fromEntries(
    ROUTING_PROVIDERS.map((provider) => {
      const efforts = getAgentProfile(provider).capabilities.routing!.efforts
      const unknown = efforts.filter((effort) => !(ROUTING_EFFORTS as readonly string[]).includes(effort))
      if (unknown.length) throw new Error(`Invalid capability block of agent profile ${provider}: routing.efforts names ${unknown.join(', ')}, which is not one of ${ROUTING_EFFORTS.join(', ')}.`)
      return [provider, Object.freeze(efforts as RoutingEffort[])]
    })
  )
) as Record<RoutingProvider, readonly RoutingEffort[]>

/** The vendor the grid files a host's candidates under, from its profile. */
const routingVendor = (provider: RoutingProvider): string => getAgentProfile(provider).capabilities.routing!.vendor

export interface RoutingCandidate {
  model: string
  effort: RoutingEffort
}

/**
 * What an entry rests on: `measured` carries a score and a cost per task; `provisional` names the nearest proxy and waits for the replay
 * bench; `developer-decision` is a seed the developer chose against the cheapest-within-5-points rule (NFR-AEX-004), that nothing has measured
 * (FR-AEX-020).
 */
export const EVIDENCE_STATUSES = ['measured', 'provisional', 'developer-decision'] as const
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number]

/** How an entry measured by the replay bench (#934) says so. */
export const REPLAY_BENCH = 'replay-bench'

export interface RoutingEvidence {
  status: EvidenceStatus
  source: string
  url: string
  date: string
  score: number | null
  /** Decimal USD amount, kept as a string so it never passes through a float. */
  costPerTaskUsd: string | null
  note: string
  /**
   * The version the score was measured on (#1516), when the candidate it seeds names a family and not a version: `claude-opus-5-5`. A family alias
   * runs whichever version the host resolves, so the evidence says which one it speaks for, and claims nothing about a later one.
   */
  measuredOn?: string
  /** The replay bench measured this entry: the one measurement that justifies a kind leaving the family of its role (FR-AEX-020). */
  measuredBy?: typeof REPLAY_BENCH
  /**
   * The effort of the candidate is provisional: the ticket of the replay bench whose result replaces it (`#934`). It says nothing about the
   * family, which the entry may have measured.
   */
  effortProvisional?: string
}

export interface RoutingExclusion {
  provider: RoutingProvider
  model: string
  /** Omitted: every effort of the model is excluded. */
  efforts?: RoutingEffort[]
}

export interface RoutingKindEntry {
  tier: string
  excluded: RoutingExclusion[]
  evidence: Record<RoutingProvider, RoutingEvidence>
}

export interface RoutingGrid {
  gridVersion: 1
  updated: string
  rule: string
  tiers: Record<string, Record<RoutingProvider, RoutingCandidate>>
  kinds: Record<TaskKind, RoutingKindEntry>
}

/**
 * `.saasfoundry.json` → `modules.harness.routing`: a project replaces a kind's tier or a tier's
 * candidate, and tunes the automatic adjustment (`adjust`, #1035).
 */
export interface RoutingOverrides {
  kinds?: Partial<Record<TaskKind, { tier: string }>>
  tiers?: Record<string, Partial<Record<RoutingProvider, RoutingCandidate>>>
  adjust?: RoutingAdjustConfig
}

export interface ResolvedRoute {
  kind: TaskKind
  provider: RoutingProvider
  tier: string
  candidate: RoutingCandidate & { id: string }
  /**
   * `project` as soon as the manifest changed the kind's tier or the tier's candidate for this provider;
   * `auto` when only the clone's own automatic adjustment (#1035) moved the kind.
   */
  source: 'shipped' | 'project' | 'auto'
  /** The shipped evidence when the resolved candidate is the shipped one; null for a project choice. */
  evidence: RoutingEvidence | null
  /** True when the candidate is on the kind's exclusion list (scores collapse there); reported, not enforced. */
  excluded: boolean
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []): boolean =>
  required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
const SAFE_ID = /^[a-z0-9][a-z0-9._:-]*$/i
const TIER_ID = /^[a-z][a-z0-9-]*$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DECIMAL = /^\d+(?:\.\d+)?$/
const TICKET_REF = /^#\d+$/

function isTaskKind(value: unknown): value is TaskKind {
  return typeof value === 'string' && (TASK_KINDS as readonly string[]).includes(value)
}

function isProvider(value: unknown): value is RoutingProvider {
  return typeof value === 'string' && hasCapability(value, 'routing')
}

function candidateIssue(value: unknown, label: string, provider: RoutingProvider): string | undefined {
  if (!object(value) || !exactKeys(value, ['model', 'effort'])) return `${label} must be { model, effort }`
  if (typeof value.model !== 'string' || !SAFE_ID.test(value.model)) return `${label}.model must be a model identifier`
  if (typeof value.effort !== 'string' || !(ROUTING_EFFORTS as readonly string[]).includes(value.effort)) return `${label}.effort must be one of ${ROUTING_EFFORTS.join(', ')}`
  // A tier agent must be able to carry the effort, otherwise the host would silently run another one.
  if (!(PROVIDER_EFFORTS[provider] as readonly string[]).includes(value.effort))
    return `${label}.effort '${value.effort}' cannot be expressed by ${provider} (${PROVIDER_EFFORTS[provider].join(', ')})`
  return undefined
}

function evidenceIssue(value: unknown, label: string): string | undefined {
  if (!object(value) || !exactKeys(value, ['status', 'source', 'url', 'date', 'score', 'costPerTaskUsd', 'note'], ['measuredOn', 'measuredBy', 'effortProvisional']))
    return `${label} must declare status, source, url, date, score, costPerTaskUsd and note (and may declare measuredOn, measuredBy and effortProvisional)`
  if (value.measuredOn !== undefined && (value.status !== 'measured' || typeof value.measuredOn !== 'string' || !SAFE_ID.test(value.measuredOn)))
    return `${label}.measuredOn must be the model identifier a measured entry was measured on`
  if (value.measuredBy !== undefined && (value.measuredBy !== REPLAY_BENCH || value.status !== 'measured' || value.measuredOn === undefined))
    return `${label}.measuredBy must be ${REPLAY_BENCH}, on a measured entry that names the version it was measured on`
  if (value.effortProvisional !== undefined && (typeof value.effortProvisional !== 'string' || !TICKET_REF.test(value.effortProvisional)))
    return `${label}.effortProvisional must name the ticket of the replay bench, as #<number>`
  if (value.measuredBy !== undefined && value.effortProvisional !== undefined) return `${label}: the replay bench measured the effort too, so it is no longer provisional`
  if (!(EVIDENCE_STATUSES as readonly unknown[]).includes(value.status)) return `${label}.status must be one of ${EVIDENCE_STATUSES.join(', ')}`
  if (typeof value.source !== 'string' || !value.source.trim() || typeof value.note !== 'string' || !value.note.trim()) return `${label} needs a source and a note`
  let url: URL
  try {
    url = new URL(String(value.url))
  } catch {
    return `${label}.url must be a URL`
  }
  if (url.protocol !== 'https:' || url.username || url.password) return `${label}.url must be a plain https URL`
  if (typeof value.date !== 'string' || !DATE.test(value.date)) return `${label}.date must be YYYY-MM-DD`
  if (value.status === 'measured') {
    if (typeof value.score !== 'number' || !Number.isFinite(value.score) || value.score < 0) return `${label}: a measured entry needs a score`
    if (typeof value.costPerTaskUsd !== 'string' || !DECIMAL.test(value.costPerTaskUsd)) return `${label}: a measured entry needs a decimal costPerTaskUsd`
  } else if (value.score !== null || value.costPerTaskUsd !== null) {
    // An entry nothing measured never claims a measurement it does not have.
    return `${label}: a ${value.status} entry has no score and no cost`
  }
  return undefined
}

/** What a route prints about the evidence of a shipped candidate; the provisional effort is said next to the effort itself. */
export function describeEvidence(evidence: RoutingEvidence): string {
  if (evidence.status === 'developer-decision') return `developer decision, not measured: ${evidence.note}`
  if (evidence.status === 'provisional') return `provisional: ${evidence.note}`
  const by = evidence.measuredBy ? ' by the replay bench' : ''
  const on = evidence.measuredOn ? ` on ${evidence.measuredOn}` : ''
  return `measured${by}${on}: ${evidence.source}, score ${evidence.score}, $${evidence.costPerTaskUsd} per task`
}

/**
 * Whether an exclusion keeps a candidate off a kind. A rule names a model, and it applies to the whole family of it (#1517): `claude-haiku-5-5`
 * keeps `haiku` off terminal-ci as well, and any version of it a host resolves the alias to, because a floor that held only for the
 * version it was written for would lapse the day a tier names the family. The family comes from the alias a name is or from the price
 * catalogue; a model nobody listed is also kept off when its name plainly says it is of the family (`claude-haiku-5-6`, a cloud form of it
 * included): a floor only ever excludes, so that guess can only keep a candidate away, which is the safe way to be wrong. A statistic never
 * reads a family from a name. A floor reads a name without its case and its spaces (`HAIKU`, `Haiku`, `CLAUDE-HAIKU-5-5`) and knows the older
 * `claude-3-5-haiku-…` and `claude-3-haiku-…` ids: it only ever excludes, so those can only keep a candidate away. The attribution of a stored line
 * is not read this way.
 */
export function excludedBy(exclusions: readonly RoutingExclusion[], provider: RoutingProvider, candidate: RoutingCandidate): boolean {
  const name = candidate.model.trim().toLowerCase()
  return exclusions.some((rule) => {
    if (rule.provider !== provider || (rule.efforts && !rule.efforts.includes(candidate.effort))) return false
    if (sameFamily(rule.model, name)) return true
    const family = familyOf(rule.model)
    return family !== undefined && plainlyOfFamily(family, candidate.model)
  })
}

/** Validate the bundled grid: closed keys, every kind and provider covered, evidence for every entry. */
export function validateRoutingGrid(value: unknown): asserts value is RoutingGrid {
  const issues: string[] = []
  if (!object(value) || value.gridVersion !== 1 || !exactKeys(value, ['gridVersion', 'updated', 'rule', 'tiers', 'kinds'])) {
    throw new Error('Invalid routing grid: expected gridVersion 1 with updated, rule, tiers and kinds.')
  }
  if (typeof value.updated !== 'string' || !DATE.test(value.updated)) issues.push('updated must be YYYY-MM-DD')
  if (typeof value.rule !== 'string' || !value.rule.trim()) issues.push('rule must describe the seeding rule')
  const tiers = object(value.tiers) ? value.tiers : {}
  if (!object(value.tiers) || Object.keys(tiers).length === 0) issues.push('tiers must not be empty')
  for (const [tier, candidates] of Object.entries(tiers)) {
    if (!TIER_ID.test(tier)) issues.push(`tier '${tier}' must be a lowercase identifier`)
    if (!object(candidates) || !exactKeys(candidates, [...ROUTING_PROVIDERS])) {
      issues.push(`tiers.${tier} must name a candidate for each of ${ROUTING_PROVIDERS.join(', ')}`)
      continue
    }
    for (const provider of ROUTING_PROVIDERS) {
      const issue = candidateIssue(candidates[provider], `tiers.${tier}.${provider}`, provider)
      if (issue) issues.push(issue)
    }
  }
  if (!object(value.kinds) || !exactKeys(value.kinds, [...TASK_KINDS])) issues.push(`kinds must be exactly ${TASK_KINDS.join(', ')}`)
  else
    for (const kind of TASK_KINDS) {
      const entry = value.kinds[kind]
      const label = `kinds.${kind}`
      if (!object(entry) || !exactKeys(entry, ['tier', 'excluded', 'evidence'])) {
        issues.push(`${label} must declare tier, excluded and evidence`)
        continue
      }
      if (typeof entry.tier !== 'string' || !object(tiers[entry.tier])) issues.push(`${label}.tier must name a declared tier`)
      if (!Array.isArray(entry.excluded)) issues.push(`${label}.excluded must be a list`)
      else
        for (const [index, rule] of entry.excluded.entries()) {
          const ok =
            object(rule) &&
            exactKeys(rule, ['provider', 'model'], ['efforts']) &&
            isProvider(rule.provider) &&
            typeof rule.model === 'string' &&
            SAFE_ID.test(rule.model) &&
            (rule.efforts === undefined || (Array.isArray(rule.efforts) && rule.efforts.length > 0 && rule.efforts.every((effort) => (ROUTING_EFFORTS as readonly unknown[]).includes(effort))))
          if (!ok) issues.push(`${label}.excluded[${index}] must be { provider, model, efforts? }`)
        }
      if (!object(entry.evidence) || !exactKeys(entry.evidence, [...ROUTING_PROVIDERS])) {
        issues.push(`${label}.evidence must cover ${ROUTING_PROVIDERS.join(', ')}`)
        continue
      }
      for (const provider of ROUTING_PROVIDERS) {
        const issue = evidenceIssue(entry.evidence[provider], `${label}.evidence.${provider}`)
        if (issue) issues.push(issue)
      }
    }
  if (issues.length) throw new Error(`Invalid routing grid:\n- ${issues.join('\n- ')}`)
  // The shipped seeds must respect their own exclusions; an override may not, and is reported.
  for (const kind of TASK_KINDS) {
    const entry = (value as unknown as RoutingGrid).kinds[kind]
    for (const provider of ROUTING_PROVIDERS) {
      if (excludedBy(entry.excluded, provider, (value as unknown as RoutingGrid).tiers[entry.tier][provider])) issues.push(`kinds.${kind} seeds an excluded ${provider} candidate`)
    }
  }
  if (issues.length) throw new Error(`Invalid routing grid:\n- ${issues.join('\n- ')}`)
}

/** Validate `modules.harness.routing`; returns the issues instead of throwing so callers can name the manifest. */
export function routingOverrideIssues(value: unknown, grid: RoutingGrid = shippedGrid): string[] {
  if (value === undefined) return []
  if (!object(value) || !exactKeys(value, [], ['kinds', 'tiers', 'adjust'])) return ['routing must be an object with optional kinds, tiers and adjust']
  const issues: string[] = [...adjustConfigIssues(value.adjust)]
  const projectTiers = object(value.tiers) ? value.tiers : {}
  if (value.tiers !== undefined && !object(value.tiers)) issues.push('routing.tiers must be an object')
  for (const [tier, candidates] of Object.entries(projectTiers)) {
    if (!TIER_ID.test(tier)) issues.push(`routing.tiers.${tier} must be a lowercase identifier`)
    if (!object(candidates) || Object.keys(candidates).length === 0 || !Object.keys(candidates).every(isProvider)) {
      issues.push(`routing.tiers.${tier} must name candidates for ${ROUTING_PROVIDERS.join(' or ')}`)
      continue
    }
    for (const [provider, candidate] of Object.entries(candidates)) {
      const issue = candidateIssue(candidate, `routing.tiers.${tier}.${provider}`, provider as RoutingProvider)
      if (issue) issues.push(issue)
    }
  }
  if (value.kinds !== undefined && !object(value.kinds)) issues.push('routing.kinds must be an object')
  for (const [kind, entry] of Object.entries(object(value.kinds) ? value.kinds : {})) {
    if (!isTaskKind(kind)) {
      issues.push(`routing.kinds.${kind} is not a task kind (${TASK_KINDS.join(', ')})`)
      continue
    }
    if (!object(entry) || !exactKeys(entry, ['tier']) || typeof entry.tier !== 'string') {
      issues.push(`routing.kinds.${kind} must be { tier }`)
      continue
    }
    const tier = entry.tier
    // A tier the project introduces must cover every provider it is resolved for.
    if (!Object.prototype.hasOwnProperty.call(grid.tiers, tier) && !object(projectTiers[tier])) issues.push(`routing.kinds.${kind}.tier '${tier}' is neither shipped nor declared in routing.tiers`)
  }
  return issues
}

validateRoutingGrid(gridData)
// Freeze an independent snapshot so mutations of the imported JSON cannot change routing.
const shippedGrid: RoutingGrid = JSON.parse(JSON.stringify(gridData))
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
deepFreeze(shippedGrid)

export const ROUTING_GRID_VERSION = shippedGrid.gridVersion

/**
 * The shipped tiers from the lightest to the strongest: the order the grid declares them in is the
 * ladder an automatic adjustment climbs or descends (#1035). A tier a project declares is not on it.
 */
export const TIER_LADDER: readonly string[] = Object.freeze(Object.keys(shippedGrid.tiers))

/** Position of a shipped tier on the ladder; -1 for a tier the project introduced. */
export function tierRank(tier: string): number {
  return TIER_LADDER.indexOf(tier)
}

/**
 * Whether the shipped grid names a family alias (`opus`, `sonnet`, `haiku`) for a coding agent's tiers (#1516): those are the agents whose host
 * resolves the version of the family itself, so a project candidate that names a full model id for them **pins** the tier, which `sf status` reports.
 * Codex and Kimi Code name models, so a model id there pins nothing the grid did not.
 */
export function shipsFamilyAliases(provider: RoutingProvider): boolean {
  return Object.values(shippedGrid.tiers).some((candidates) => isFamilyAlias(candidates[provider].model))
}

/** A deep copy of the shipped grid, for display. */
export function getRoutingGrid(): RoutingGrid {
  return JSON.parse(JSON.stringify(shippedGrid))
}

export function isRoutingProvider(value: unknown): value is RoutingProvider {
  return isProvider(value)
}

/** The routed agents, for a message that tells a developer which ones a command takes. */
const routedAgents = (): string => `Routed coding agents: ${ROUTING_PROVIDERS.join(', ')}.`

/**
 * Why an agent has no route, naming the limitation its profile documents (FR-MAH-020): never a bare "no routing". An
 * agent nobody registered has no profile and so no reason, and is said to be unregistered, with a hint when its name is
 * close to a registered id (`Did you mean kimi?`): the name is still refused, never read as the id it resembles.
 */
export function routingUnavailableReason(id: string): string {
  const profile = findAgentProfile(id)
  if (!profile) return `'${id}' is not a registered coding agent.${agentSuggestion(id)}`
  return `${id} (${profile.displayName}) cannot be routed: ${capabilityLimitation(id, 'routing') ?? 'its profile declares no routing.'}`
}

/** An agent a command takes as `--provider`: a routed one, or an error that says why that agent is not. */
export function parseRoutingProvider(value: unknown): RoutingProvider {
  if (isProvider(value)) return value
  throw new Error(`${routingUnavailableReason(String(value))} ${routedAgents()}`)
}

/** The error for a project that declares coding agents and none of them is routed: each one says why. */
export function noRoutedAgentError(declared: readonly string[]): Error {
  const reasons = declared.map(routingUnavailableReason).join(' ')
  return new Error(`None of the declared coding agents (${declared.join(', ')}) has routing candidates. ${reasons} ${routedAgents()}`)
}

export function parseTaskKind(value: unknown): TaskKind {
  if (!isTaskKind(value)) throw new Error(`Unknown task kind '${String(value)}'. Task kinds: ${TASK_KINDS.join(', ')}.`)
  return value
}

/** The candidate a tier runs for a provider: the project's declaration when it made one, otherwise the shipped grid. Undefined for a tier nobody declared. */
export function resolveTierCandidate(tier: string, provider: RoutingProvider, overrides?: RoutingOverrides): RoutingCandidate | undefined {
  const declared = overrides?.tiers && Object.prototype.hasOwnProperty.call(overrides.tiers, tier) ? overrides.tiers[tier]?.[provider] : undefined
  const shipped = Object.prototype.hasOwnProperty.call(shippedGrid.tiers, tier) ? shippedGrid.tiers[tier][provider] : undefined
  const candidate = declared ?? shipped
  return candidate ? { model: candidate.model, effort: candidate.effort } : undefined
}

/** Whether the grid keeps this candidate off a kind (scores collapse there); the automatic adjustment treats it as a floor it never crosses. */
export function isCandidateExcluded(kind: TaskKind, provider: RoutingProvider, candidate: RoutingCandidate): boolean {
  return excludedBy(shippedGrid.kinds[kind].excluded, provider, candidate)
}

/** The tier the automatic adjustment moved a kind to, for one provider (#1035). */
export type AutoKinds = Partial<Record<TaskKind, { tier: string }>>

/**
 * Resolve one kind for one provider. The order is the developer's shared override, then the local
 * automatic move (`auto`, from the clone's own delegation outcomes), then the shipped grid. An automatic
 * move to a tier that no longer exists is ignored, not an error: the grid may have moved on since.
 */
export function resolveRoute(kind: TaskKind, provider: RoutingProvider, overrides?: RoutingOverrides, auto?: AutoKinds): ResolvedRoute {
  const issues = routingOverrideIssues(overrides)
  if (issues.length) throw new Error(`Invalid modules.harness.routing:\n- ${issues.join('\n- ')}`)
  const shipped = shippedGrid.kinds[kind]
  const autoTier = !overrides?.kinds?.[kind] && auto?.[kind] && resolveTierCandidate(auto[kind]!.tier, provider, overrides) ? auto[kind]!.tier : undefined
  const tier = overrides?.kinds?.[kind]?.tier ?? autoTier ?? shipped.tier
  const projectCandidate = overrides?.tiers?.[tier]?.[provider]
  const shippedCandidate = shippedGrid.tiers[tier]?.[provider]
  const candidate = projectCandidate ?? shippedCandidate
  if (!candidate) throw new Error(`Tier '${tier}' has no ${provider} candidate: declare routing.tiers.${tier}.${provider} in .saasfoundry.json.`)
  const shippedSeed = shippedGrid.tiers[shipped.tier][provider]
  const isShippedSeed = candidate.model === shippedSeed.model && candidate.effort === shippedSeed.effort
  const source = projectCandidate !== undefined || (tier !== shipped.tier && autoTier === undefined) ? 'project' : tier !== shipped.tier ? 'auto' : 'shipped'
  return {
    kind,
    provider,
    tier,
    candidate: { id: createExecutionCandidateId(routingVendor(provider), provider, candidate.model, candidate.effort), model: candidate.model, effort: candidate.effort },
    source,
    evidence: isShippedSeed ? { ...shipped.evidence[provider] } : null,
    excluded: excludedBy(shipped.excluded, provider, candidate)
  }
}

export interface TierAssignment {
  tier: string
  provider: RoutingProvider
  candidate: ResolvedRoute['candidate']
  /** `project` when the manifest declares this tier's candidate for the provider, or the tier itself. */
  source: 'shipped' | 'project'
  /** The kinds routed to this tier, in display order. */
  kinds: TaskKind[]
  /** Every other kind with the tier it goes to, so a tier agent can say when not to use it. */
  elsewhere: { kind: TaskKind; tier: string }[]
  /** The kinds whose exclusion list names this tier's candidate; reported, not enforced. */
  excludedFor: TaskKind[]
}

/** Group the resolved routes of one provider by tier: one entry per tier that serves at least one kind. */
export function listTierAssignments(provider: RoutingProvider, overrides?: RoutingOverrides, auto?: AutoKinds): TierAssignment[] {
  const routes = TASK_KINDS.map((kind) => resolveRoute(kind, provider, overrides, auto))
  const order = [...Object.keys(shippedGrid.tiers), ...Object.keys(overrides?.tiers ?? {})]
  const tiers = [...new Set(order)].filter((tier) => routes.some((route) => route.tier === tier))
  return tiers.map((tier) => {
    const served = routes.filter((route) => route.tier === tier)
    const shippedTier = Object.prototype.hasOwnProperty.call(shippedGrid.tiers, tier)
    return {
      tier,
      provider,
      candidate: served[0].candidate,
      source: !shippedTier || overrides?.tiers?.[tier]?.[provider] !== undefined ? 'project' : 'shipped',
      kinds: served.map((route) => route.kind),
      elsewhere: routes.filter((route) => route.tier !== tier).map((route) => ({ kind: route.kind, tier: route.tier })),
      excludedFor: served.filter((route) => route.excluded).map((route) => route.kind)
    }
  })
}
