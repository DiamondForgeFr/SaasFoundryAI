import { createHash, randomUUID } from 'crypto'
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'fs/promises'
import { dirname, join, resolve } from 'path'

import {
  AgentInstructionsReport,
  AgentInstructionsError,
  CLAUDE_CODE_RULE_PATH,
  hasGeneratedRegion,
  HarnessAgent,
  installAgentInstructions,
  installPlannedAgentInstructions,
  AgentInstructionPlan,
  planAgentInstructions,
  AgentInstructionFile,
  classifyManagedFile,
  inspectInstructionSource,
  recordsReferenceOnlyBridge,
  type ManagedFileState
} from './agent-instructions'
import { inspectGitAgentScope, configureLocalAgentExcludes, removeLocalAgentExcludes, NotGitRepositoryError, GitAgentScope } from './git-agent-scope'
import { safeWriteAgentFile } from './agent-file-writer'
import { getAgentIds, isHarnessAgent, getSharedAgentEntrypoints, unregisteredAgentNotice } from './agent-registry'
import {
  clearLocalDelegation,
  DELEGATION_SCOPES,
  DelegationScope,
  DelegationState,
  isDelegationScope,
  loadDelegationState,
  NO_HARNESS_REASON,
  readLocalDelegation,
  resolveDelegation,
  TicketDeliveryDecision,
  validateDelegation,
  writeLocalDelegation
} from './delegation'
import { CODEX_HOOKS_PATH } from './delegation-hooks'
import { requireLedgerDir } from './delegation-ledger'
import { DEFAULT_SHELL_SHAPE, recordedShellShape, validateGuardConfig } from './shell-guard-mode'
import { isQueueLimit, QUEUE_LIMIT_DEFAULT, validateTestsConfig, type HarnessTests } from '../ci/queue-limit'
import type { ShellShapeMode } from './tool-call-guard'
import { summarizeHarnessSettings, syncHarnessSettings, syncScaffoldSettingsTemplates } from './harness-settings'
import { parseRoutingProvider, parseTaskKind, ROUTING_PROVIDERS, routingOverrideIssues, TASK_KINDS, type RoutingProvider, type TaskKind } from './routing-grid'
import { appliedMove, describeReplaced, replacedCandidates, updateLocalRouting, withLogEntry } from './routing-local'
import { renderTierAgents, TIER_AGENT_PATH } from './tier-agents'
import { harnessInstallerMeta } from '../installers/harness.installer'
import { NoSrsBackendError, recordedSrsExempt, srsTicketGateOf, type SrsExemptKind, type SrsTicketGateState } from '../srs/ticket-gate'
import { SaaSFoundryManifest } from '../types'

const AGENTS = getAgentIds()

export interface AgentSupportInventory {
  configuredAgents: HarnessAgent[]
  sharedAgents: HarnessAgent[]
  localAgents: HarnessAgent[]
  discovered: { claudeInstructions: boolean; sharedInstructions: boolean; sharedSkills: boolean }
  runtime: 'not-checked'
}

export interface AgentSupportResult {
  scope: 'local' | 'shared'
  localStateChanged: boolean
  configuredAgents: HarnessAgent[]
  sharedAgents: HarnessAgent[]
  localAgents: HarnessAgent[]
  report: AgentInstructionsReport
  manifestChanged: boolean
  previewPlan?: AgentInstructionPlan
  fingerprint?: string
}

export type AgentSelectionMode = 'add' | 'replace'

interface SupportParams {
  targetPath: string
  scope?: string
  /** Add to the selected scope (default) or make its declaration exact. */
  mode?: AgentSelectionMode
  /** Internal read-only projection; never creates locks, excludes or files. */
  preview?: boolean
  /** Revalidate an approved adoption snapshot under the coordinator lock. */
  verify?: () => Promise<AgentInstructionPlan>
  adoption?: boolean
  /**
   * A shared refresh also reconciles `.claude/settings.json` (the delegation capture hooks, #1035).
   * Enabling or replacing an agent never touches the host settings of the project (#660).
   */
  refreshSettings?: boolean
}
interface ManifestSnapshot {
  manifest: SaaSFoundryManifest
  content: string
  mode: number
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function validateAgents(agents: unknown): asserts agents is HarnessAgent[] {
  if (!Array.isArray(agents) || agents.length === 0 || agents.some((agent) => !isHarnessAgent(agent))) {
    const notice = unregisteredAgentNotice(agents)
    throw new Error(
      `${notice ? `${notice} ` : ''}Choose coding agents from the registered tool profiles: ${AGENTS.join(', ')}. Use sf agents catalog for profiles. Model/provider names are not tool identifiers.`
    )
  }
}

function resolveScope(scope?: string): 'local' | 'shared' {
  if (scope === undefined || scope === 'local') return 'local'
  if (scope === 'shared') return 'shared'
  throw new Error('Agent scope must be local (default) or shared.')
}

function selectAgents(previous: HarnessAgent[], requested: HarnessAgent[] | undefined, mode: AgentSelectionMode): HarnessAgent[] {
  if (requested === undefined) return previous
  return mode === 'replace' ? union(requested) : union(previous, requested)
}

/** Validate only manifest fields consumed here; retain unrelated configuration. */
function validateManifest(value: unknown): asserts value is SaaSFoundryManifest {
  if (
    !isObject(value) ||
    typeof value.version !== 'string' ||
    !value.version ||
    typeof value.projectName !== 'string' ||
    !value.projectName ||
    !['monorepo', 'multirepo', 'cli'].includes(String(value.structure))
  ) {
    throw new Error('Invalid SaaSFoundry manifest: expected version, projectName and a supported structure.')
  }
  if (value.modules !== undefined) {
    if (!isObject(value.modules)) throw new Error('Invalid manifest modules configuration.')
    if (value.modules.harness !== undefined) {
      const harness = value.modules.harness
      if (!isObject(harness) || !Number.isInteger(harness.version) || Number(harness.version) < 0) throw new Error('Invalid manifest harness version.')
      if (harness.managed !== undefined && typeof harness.managed !== 'boolean') throw new Error('Invalid manifest managed harness capability.')
      if (harness.agents !== undefined) validateAgents(harness.agents)
      if (harness.delegation !== undefined) validateDelegation(harness.delegation)
      if (harness.guard !== undefined) validateGuardConfig(harness.guard)
      if (harness.tests !== undefined) validateTestsConfig(harness.tests)
    }
  }
  if (value.fileHashes !== undefined && (!isObject(value.fileHashes) || Object.values(value.fileHashes).some((hash) => typeof hash !== 'string'))) {
    throw new Error('Invalid manifest generated-file baselines.')
  }
}

async function regularPath(root: string, relativePath: string, kind: 'file' | 'directory', required = true): Promise<boolean> {
  let current = root
  // Do not resolve symlinks inside the project into another checkout or user's files.
  const parts = relativePath ? relativePath.split('/') : []
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) current = join(current, parts[index])
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) throw new Error(`Cannot manage agent support through symbolic link: ${current}`)
      const expectedDirectory = index < parts.length - 1 || kind === 'directory'
      if (expectedDirectory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Expected a regular ${expectedDirectory ? 'directory' : 'file'}: ${current}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !required) return false
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`No managed harness at ${root}: required ${relativePath || 'project directory'} is missing.`)
      throw error
    }
  }
  return true
}

async function snapshot(root: string): Promise<ManifestSnapshot> {
  await regularPath(root, '.saasfoundry.json', 'file')
  const path = join(root, '.saasfoundry.json')
  const content = await readFile(path, 'utf8')
  let manifest: unknown
  try {
    manifest = JSON.parse(content)
  } catch {
    throw new Error('Invalid JSON in .saasfoundry.json; no agent setup was performed.')
  }
  validateManifest(manifest)
  return { manifest, content, mode: (await lstat(path)).mode & 0o777 }
}

function configured(manifest: SaaSFoundryManifest, source: 'claude' | 'codex' | 'mixed' | 'missing' = 'claude', scaffolded = false): HarnessAgent[] {
  // An omitted declaration means Claude Code for every SaaSFoundry install: a CLAUDE.md
  // one, or since #937 an AGENTS.md carrying the generated region. Only a user-written
  // AGENTS.md (a Codex-first adoption) falls back to Codex.
  return [...new Set(manifest.modules?.harness?.agents ?? (source === 'codex' && !scaffolded ? ['codex'] : ['claude-code']))] as HarnessAgent[]
}

async function inspect(root: string) {
  const before = await snapshot(root)
  const instructions = await inspectInstructionSource(root)
  if (instructions.source === 'missing') throw new Error(`No managed harness at ${root}: CLAUDE.md or AGENTS.md is required. Configure project instructions before adoption.`)
  await regularPath(root, '.claude/skills', 'directory', false)
  const sharedSkills = await regularPath(root, '.agents/skills', 'directory', false)
  return {
    before,
    source: instructions.source,
    scaffolded: await hasGeneratedRegion(root),
    discovered: { claudeInstructions: instructions.claudeInstructions, sharedInstructions: instructions.sharedInstructions, sharedSkills }
  }
}

/**
 * The developer's recorded consent to delegate ticket delivery (#1026), read-only: the shared team
 * default, the clone's own override and the effective value. `not-asked` while neither exists,
 * `unavailable` on a project without a harness block.
 */
export async function readDelegation(targetPath: string): Promise<DelegationState> {
  const root = resolve(targetPath)
  const { manifest } = await snapshot(root)
  return loadDelegationState(root, manifest)
}

export interface DelegationRecord extends DelegationState {
  scope: DelegationScope
  /** False when the same decision was already recorded in that scope: nothing was written. */
  changed: boolean
}

function requireHarness(manifest: SaaSFoundryManifest, what = 'a delegation answer'): NonNullable<NonNullable<SaaSFoundryManifest['modules']>['harness']> {
  const harness = manifest.modules?.harness
  if (!harness) throw new Error(`Cannot record ${what}: ${NO_HARNESS_REASON}.`)
  return harness
}

function requireScope(scope: string | undefined, allowed: readonly DelegationScope[] = DELEGATION_SCOPES): DelegationScope {
  const resolved = scope ?? allowed[0]
  if (!isDelegationScope(resolved) || !allowed.includes(resolved)) throw new Error(`Delegation scope must be ${allowed.join(' or ')}${allowed[0] === 'shared' ? ' (default shared)' : ''}.`)
  return resolved
}

/**
 * Record the developer's answer. The **shared** scope (default) writes `modules.harness.delegation`
 * through the same atomic, edit-detecting manifest replacement as `sf agents enable`: it is the
 * team's default and travels with the repository. The **local** scope keeps an override in the Git
 * directory of this clone, never tracked, that wins over the shared answer for this clone only.
 * Repeating the answer already recorded in that scope keeps its `decidedAt` and writes nothing; the
 * opposite answer replaces it.
 */
export async function recordDelegation(params: { targetPath: string; ticketDelivery: TicketDeliveryDecision; scope?: string; now?: () => Date }): Promise<DelegationRecord> {
  const scope = requireScope(params.scope)
  const root = resolve(params.targetPath)
  const before = await snapshot(root)
  const harness = requireHarness(before.manifest)
  const recorded = { ticketDelivery: params.ticketDelivery, decidedAt: (params.now?.() ?? new Date()).toISOString() }
  const local = await readLocalDelegation(root)
  if (scope === 'local') {
    if (local?.ticketDelivery === params.ticketDelivery) return { ...resolveDelegation(harness.delegation, local), scope, changed: false }
    await writeLocalDelegation(root, recorded)
    return { ...resolveDelegation(harness.delegation, recorded), scope, changed: true }
  }
  if (harness.delegation?.ticketDelivery === params.ticketDelivery) return { ...resolveDelegation(harness.delegation, local), scope, changed: false }
  await persist(root, before, { ...before.manifest, modules: { ...before.manifest.modules, harness: { ...harness, delegation: recorded } } })
  return { ...resolveDelegation(recorded, local), scope, changed: true }
}

/** What the guard hook does with a shell line that is not one plain command, and where that comes from. */
export interface ShellGuardState {
  shellShape: ShellShapeMode
  /** `manifest`: recorded in `.saasfoundry.json`. `default`: nothing is recorded, and absence means `refuse`. */
  source: 'manifest' | 'default'
}

export interface ShellGuardRecord extends ShellGuardState {
  /** False when the same mode was already recorded: nothing was written. */
  changed: boolean
}

/** The shell shape mode a project records (#1251), read-only: `refuse` by default. */
export async function readShellGuard(targetPath: string): Promise<ShellGuardState> {
  const { manifest } = await snapshot(resolve(targetPath))
  const recorded = recordedShellShape(manifest)
  return { shellShape: recorded ?? DEFAULT_SHELL_SHAPE, source: recorded === undefined ? 'default' : 'manifest' }
}

/**
 * Record the shell shape mode in `modules.harness.guard.shellShape` (#1251) through the same atomic, edit-detecting
 * manifest replacement as `sf agents delegation`: it is the team's default and travels with the repository. Every
 * other key of the harness block, and of the guard block, is kept. Recording the mode already recorded writes nothing.
 */
export async function recordShellGuard(params: { targetPath: string; shellShape: ShellShapeMode }): Promise<ShellGuardRecord> {
  const root = resolve(params.targetPath)
  const before = await snapshot(root)
  const harness = requireHarness(before.manifest, 'the shell shape mode')
  if (harness.guard?.shellShape === params.shellShape) return { shellShape: params.shellShape, source: 'manifest', changed: false }
  await persist(root, before, { ...before.manifest, modules: { ...before.manifest.modules, harness: { ...harness, guard: { ...harness.guard, shellShape: params.shellShape } } } })
  return { shellShape: params.shellShape, source: 'manifest', changed: true }
}

/**
 * Record the limit of full test runs in `modules.harness.tests.maxConcurrentFullRuns` (#1330), through the same atomic,
 * edit-detecting manifest replacement as the shell shape mode: it is the team's setting and travels with the repository.
 * `undefined` (the default) removes the key, and the block with it when nothing else is in it. Recording the value already
 * recorded writes nothing. Every other key of the harness block is kept.
 */
export async function recordQueueLimit(params: { targetPath: string; limit: number | undefined }): Promise<{ limit: number; changed: boolean }> {
  const root = resolve(params.targetPath)
  const before = await snapshot(root)
  const harness = requireHarness(before.manifest, 'the limit of full test runs')
  const recorded = harness.tests?.maxConcurrentFullRuns
  if (params.limit !== undefined && !isQueueLimit(params.limit)) throw new Error('The limit of full test runs must be a whole number from 1 to 16.')
  if (recorded === params.limit) return { limit: params.limit ?? QUEUE_LIMIT_DEFAULT, changed: false }
  const nextHarness = { ...harness }
  if (params.limit === undefined) {
    const tests: HarnessTests = { ...harness.tests }
    delete tests.maxConcurrentFullRuns
    if (Object.keys(tests).length > 0) nextHarness.tests = tests
    else delete nextHarness.tests
  } else {
    nextHarness.tests = { ...harness.tests, maxConcurrentFullRuns: params.limit }
  }
  await persist(root, before, { ...before.manifest, modules: { ...before.manifest.modules, harness: nextHarness } })
  return { limit: params.limit ?? QUEUE_LIMIT_DEFAULT, changed: true }
}

export interface SrsTicketGateRecord extends SrsTicketGateState {
  /** False when the same kinds were already recorded: nothing was written. */
  changed: boolean
}

/** The SRS ticket gate a project records (#1380), read-only: bug and internal-task exempt by default. */
export async function readSrsTicketGate(targetPath: string): Promise<SrsTicketGateState & { applies: boolean }> {
  const { manifest } = await snapshot(resolve(targetPath))
  return { ...srsTicketGateOf(manifest), applies: Boolean(manifest.tools?.srs?.backend) }
}

/**
 * Record the kinds the SRS ticket gate exempts in `tools.srs.ticketGate.exempt` (#1380), through the same atomic,
 * edit-detecting manifest replacement as the shell shape mode: it is the team's rule and travels with the repository.
 * A project without an SRS backend has no gate to set. Recording the kinds already recorded writes nothing.
 */
export async function recordSrsTicketGate(params: { targetPath: string; exempt: SrsExemptKind[] }): Promise<SrsTicketGateRecord> {
  const root = resolve(params.targetPath)
  const before = await snapshot(root)
  const srs = before.manifest.tools?.srs
  if (!isObject(srs) || !srs.backend) throw new NoSrsBackendError()
  const recorded = recordedSrsExempt(before.manifest)
  if (recorded !== undefined && recorded.join() === params.exempt.join()) return { exempt: recorded, source: 'manifest', changed: false }
  await persist(root, before, { ...before.manifest, tools: { ...before.manifest.tools, srs: { ...srs, ticketGate: { ...srs.ticketGate, exempt: [...params.exempt] } } } })
  return { exempt: [...params.exempt], source: 'manifest', changed: true }
}

export interface RoutingPromotion {
  kind: TaskKind
  tier: string
  /** The providers whose automatic move was shared. */
  providers: RoutingProvider[]
  /** Providers whose own move for the kind was dropped because the shared override now decides for all of them. */
  dropped: RoutingProvider[]
}

export interface PromoteRoutingResult {
  promoted: RoutingPromotion[]
  skipped: { kind: TaskKind; reason: string }[]
  manifestChanged: boolean
}

/**
 * Share the automatic moves of this clone (#1035): copy a kind's tier from the local routing layer into
 * `modules.harness.routing.kinds` of the manifest through the same atomic, edit-detecting replacement as
 * `sf agents enable`, as a change the team reviews in Git. The local entry is dropped, since the shared
 * override now carries the choice for every provider. A kind the manifest already overrides is left
 * alone: the developer's choice wins, and promoting must not replace it silently.
 */
export async function promoteLocalRouting(params: { targetPath: string; kind?: string; provider?: string; now?: () => Date }): Promise<PromoteRoutingResult> {
  const root = resolve(params.targetPath)
  const dir = await requireLedgerDir(root)
  const kindFilter = params.kind === undefined ? undefined : parseTaskKind(params.kind)
  const providerFilter = params.provider === undefined ? undefined : parseRoutingProvider(params.provider)
  const at = (params.now?.() ?? new Date()).toISOString()
  return updateLocalRouting<PromoteRoutingResult>(dir, async (local) => {
    const before = await snapshot(root)
    const harness = before.manifest.modules?.harness
    if (!harness) throw new Error(`Cannot promote a routing move: ${NO_HARNESS_REASON}.`)
    const routing = harness.routing ?? {}
    const promoted: RoutingPromotion[] = []
    const skipped: PromoteRoutingResult['skipped'] = []
    const kinds: Partial<Record<TaskKind, { tier: string }>> = { ...routing.kinds }
    let next = local
    for (const kind of kindFilter ? [kindFilter] : TASK_KINDS.filter((candidate) => local.kinds[candidate])) {
      const entries = ROUTING_PROVIDERS.flatMap((provider) => (local.kinds[kind]?.[provider] ? [{ provider, entry: local.kinds[kind]![provider]! }] : []))
      if (!entries.length) {
        skipped.push({ kind, reason: 'there is no automatic move to promote' })
        continue
      }
      if (routing.kinds?.[kind]) {
        skipped.push({ kind, reason: `modules.harness.routing already overrides ${kind}: the shared choice wins, remove it first to promote the move` })
        continue
      }
      const asked = providerFilter ? entries.filter((entry) => entry.provider === providerFilter) : entries
      if (!asked.length) {
        skipped.push({ kind, reason: `there is no automatic move of ${providerFilter} to promote` })
        continue
      }
      // What is shared is what applies here. A lapsed move rests on candidates its tiers no longer run: sharing it would pin the team to a tier nothing measured.
      const chosen = asked.flatMap(({ provider }) => {
        const move = appliedMove(local, kind, provider, routing)
        return move ? [{ provider, entry: move }] : []
      })
      const lapsed = asked.filter(({ provider }) => !chosen.some((entry) => entry.provider === provider))
      const why = lapsed.map((entry) => `${entry.provider}: ${describeReplaced(replacedCandidates(entry.entry, entry.provider, routing))}`).join('; ')
      if (!chosen.length) {
        skipped.push({ kind, reason: `the automatic move lapsed (${why}): there is nothing to promote, sf agents routing reset ${kind} clears it` })
        continue
      }
      // A shared override covers every provider: without a name, the move of one agent would pin the agent whose move lapsed
      if (lapsed.length && !providerFilter) {
        skipped.push({ kind, reason: `the automatic move lapsed (${why}) and a shared override covers every provider: name the move to promote with --provider <agent>` })
        continue
      }
      const tiers = [...new Set(chosen.map((entry) => entry.entry.tier))]
      if (tiers.length > 1)
        throw new Error(
          `The automatic moves of ${kind} differ (${chosen.map((entry) => `${entry.provider}: ${entry.entry.tier}`).join(', ')}) and a shared override covers every provider: promote one with --provider <agent>.`
        )
      kinds[kind] = { tier: tiers[0] }
      const dropped = entries.filter((entry) => !chosen.some((kept) => kept.provider === entry.provider)).map((entry) => entry.provider)
      promoted.push({ kind, tier: tiers[0], providers: chosen.map((entry) => entry.provider), dropped })
      const remaining = { ...next.kinds }
      delete remaining[kind]
      const boundaries = { ...next.boundaries, [kind]: Object.fromEntries(entries.map((entry) => [entry.provider, at])) }
      // The evidence starts over, and so does what was last said about the kind.
      const holds = { ...next.holds }
      delete holds[kind]
      next = { ...next, kinds: remaining, boundaries, holds }
      for (const entry of chosen) {
        next = withLogEntry(next, {
          at,
          action: 'promote',
          kind,
          provider: entry.provider,
          from: entry.entry.from,
          to: entry.entry.tier,
          evidence: entry.entry.evidence,
          note: 'copied to modules.harness.routing'
        })
      }
    }
    if (!promoted.length) return { result: { promoted, skipped, manifestChanged: false } }
    const nextRouting = { ...routing, kinds }
    const issues = routingOverrideIssues(nextRouting)
    if (issues.length) throw new Error(`Invalid modules.harness.routing after the promotion:\n- ${issues.join('\n- ')}`)
    const manifestChanged = await persist(root, before, { ...before.manifest, modules: { ...before.manifest.modules, harness: { ...harness, routing: nextRouting } } })
    return { next, result: { promoted, skipped, manifestChanged } }
  })
}

/** Remove this clone's override so the shared answer applies again. */
export async function clearDelegation(params: { targetPath: string; scope?: string }): Promise<DelegationRecord> {
  const scope = requireScope(params.scope, ['local'])
  const root = resolve(params.targetPath)
  const { manifest } = await snapshot(root)
  const harness = requireHarness(manifest)
  const changed = await clearLocalDelegation(root)
  return { ...resolveDelegation(harness.delegation), scope, changed }
}

export async function readAgentSupport(targetPath: string): Promise<AgentSupportInventory> {
  const root = resolve(targetPath)
  const { before, discovered, source, scaffolded } = await inspect(root)
  const git = await optionalGitScope(root)
  const local = git ? await readLocalState(git) : emptyLocalState()
  const sharedAgents = configured(before.manifest, source, scaffolded)
  return { configuredAgents: union(sharedAgents, local.agents), sharedAgents, localAgents: local.agents, discovered, runtime: 'not-checked' }
}

export interface TierAgentFileState {
  path: string
  state: ManagedFileState
}

export interface TierAgentInspection {
  tierAgents: TierAgentFileState[]
  /** Why the tier agents could not be compared with the grid: overrides that do not render, or a private inventory that cannot be read. */
  issue?: string
}

const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, ' ').trim()

/**
 * How each tier agent a refresh would write stands on disk (#933), read-only. The files are rendered
 * from the routing grid this CLI ships and the manifest's `modules.harness.routing`, then each one is
 * classified with the refresh's own conflict rule (`classifyManagedFile`) against the baseline the
 * manifest records, or the private inventory of this clone for a tier agent a local setup wrote. Nothing
 * of the project is executed and nothing is written: a link, a case-colliding name or any target the
 * refresh would refuse to touch counts as `edited`, since the refresh leaves it alone like an edit.
 */
export async function inspectTierAgents(targetPath: string, manifest: SaaSFoundryManifest, agents: readonly HarnessAgent[]): Promise<TierAgentInspection> {
  const root = resolve(targetPath)
  let files
  try {
    files = renderTierAgents(agents, manifest.modules?.harness?.routing)
  } catch (error) {
    return { tierAgents: [], issue: oneLine(error) }
  }
  let local: LocalAgentState | undefined
  const tierAgents: TierAgentFileState[] = []
  for (const file of files) {
    const rendered = Buffer.from(file.content)
    let current: Buffer | undefined
    try {
      current = await checkLocalPath(root, file.path)
    } catch {
      tierAgents.push({ path: file.path, state: 'edited' })
      continue
    }
    let state = classifyManagedFile(current, rendered, [manifest.fileHashes?.[file.path]])
    if (state === 'edited') {
      // A tier agent written by a local setup keeps its baseline in this clone's private inventory, not in the manifest.
      try {
        const git = await optionalGitScope(root)
        local ??= git ? await readLocalState(git) : emptyLocalState()
      } catch (error) {
        return { tierAgents: [], issue: oneLine(error) }
      }
      state = classifyManagedFile(current, rendered, [manifest.fileHashes?.[file.path], local.fileHashes[file.path], local.pendingFileHashes?.[file.path]])
    }
    tierAgents.push({ path: file.path, state })
  }
  return { tierAgents }
}

/** Atomic replacement, refusing detected edits instead of overwriting a newer manifest. */
async function persist(root: string, before: ManifestSnapshot, next: SaaSFoundryManifest): Promise<boolean> {
  const current = await snapshot(root)
  if (current.content !== before.content) throw new Error('Manifest changed during agent setup. Existing changes were preserved; inspect the generated files and retry.')
  if (JSON.stringify(before.manifest) === JSON.stringify(next)) return false
  const destination = join(root, '.saasfoundry.json')
  const temporary = join(root, `.saasfoundry.agents-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', before.mode)
    try {
      await handle.writeFile(JSON.stringify(next, null, 2) + '\n')
      await handle.sync()
    } finally {
      await handle.close()
    }
    const latest = await snapshot(root)
    if (latest.content !== before.content) throw new Error('Manifest changed before saving agent support. Changes were preserved; retry setup.')
    await rename(temporary, destination)
    return true
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

async function apply(params: SupportParams, requested?: HarnessAgent[]): Promise<AgentSupportResult> {
  const scope = resolveScope(params.scope)
  const mode = params.mode ?? 'add'
  if (scope === 'local') return applyLocal(params, requested)
  const root = resolve(params.targetPath)
  const { before, source, scaffolded } = await inspect(root)
  const git = await optionalGitScope(root)
  const local = git ? await readLocalState(git) : emptyLocalState()
  if (params.preview) {
    const previous = configured(before.manifest, source, scaffolded)
    const candidates = selectAgents(previous, requested, mode)
    const plan = await planAgentInstructions({
      targetPath: root,
      agents: candidates,
      manifest: before.manifest,
      referenceOnly: params.adoption || recordsReferenceOnlyBridge(local.fileHashes)
    })
    const report: AgentInstructionsReport = { written: [], unchanged: [], conflicts: [], warnings: [...plan.warnings], fileHashes: {} }
    for (const file of plan.files) {
      const current = await checkLocalPath(root, file.path)
      const state = classifyManagedFile(current, file.content, [before.manifest.fileHashes?.[file.path]])
      if (state === 'ok') report.unchanged.push(file.path)
      else if (state === 'edited' && !file.merge) report.conflicts.push(file.path)
      else report.written.push(file.path)
      // A merged file (AGENTS.md's generated region) is project-owned: no baseline.
      if (!report.conflicts.includes(file.path) && !file.merge) report.fileHashes[file.path] = hash(file.content)
    }
    // A dry run names the shared copies the refresh would retire (#1248); an edited one is reported when applied.
    for (const path of plan.retired ?? []) {
      const current = await checkLocalPath(root, path).catch(() => undefined)
      if (!current) (report.releasedHashes ??= []).push(path)
      else if (hash(current) === before.manifest.fileHashes?.[path]) {
        ;(report.removed ??= []).push(path)
        ;(report.releasedHashes ??= []).push(path)
      } else report.warnings.push(`${path}: no longer generated, and edited; kept. Merge what you still need, then delete it.`)
    }
    return {
      scope,
      configuredAgents: union(previous, local.agents),
      sharedAgents: previous,
      localAgents: local.agents,
      report,
      manifestChanged: false,
      localStateChanged: false,
      previewPlan: plan,
      fingerprint: hash(Buffer.from(JSON.stringify({ manifest: before.content, local, index: git?.trackedEntries, head: git?.headPaths, planned: planDigest(plan) })))
    }
  }
  if (git) await mkdir(dirname(statePath(git)), { recursive: true })
  const lockPath = git ? join(dirname(statePath(git)), 'agents.lock') : join(root, '.saasfoundry.agents.lock')
  let lock
  try {
    lock = await open(lockPath, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('Another agent setup holds .saasfoundry.agents.lock. Wait for it to finish; if interrupted, inspect that lock before retrying.')
    throw error
  }
  let partialReport: AgentInstructionsReport | undefined
  let primaryFailure: unknown
  try {
    const verifiedPlan = await params.verify?.()
    if (verifiedPlan && (await inspect(root)).source !== source) throw new Error('Instruction source changed during shared preflight; generate a fresh preview.')
    // Cooperating enables cannot overwrite each other; external manifest edits are
    // checked again before saving. No installer, hooks, Git commands or credentials.
    if ((await snapshot(root)).content !== before.content) throw new Error('Manifest changed before agent setup; retry with the current configuration.')
    if (git && JSON.stringify(await readLocalState(git)) !== JSON.stringify(local)) throw new Error('Private agent inventory changed before shared setup; retry with current configuration.')
    const previous = configured(before.manifest, source, scaffolded)
    const candidates = selectAgents(previous, requested, mode)
    const report = verifiedPlan
      ? await installPlannedAgentInstructions(root, verifiedPlan, before.manifest.fileHashes ?? {})
      : await installAgentInstructions({
          targetPath: root,
          agents: candidates,
          manifest: before.manifest,
          referenceOnly: params.adoption || recordsReferenceOnlyBridge(local.fileHashes)
        })
    partialReport = report
    const configuredAgents = report.conflicts.length ? previous : candidates
    const next: SaaSFoundryManifest = { ...before.manifest }
    if (!report.conflicts.length) {
      next.modules = {
        ...before.manifest.modules,
        harness: {
          ...before.manifest.modules?.harness,
          version: before.manifest.modules?.harness?.version ?? (params.adoption ? 0 : harnessInstallerMeta.currentVersion),
          agents: configuredAgents
        }
      }
    }
    if (Object.keys(report.fileHashes).length) next.fileHashes = { ...before.manifest.fileHashes, ...report.fileHashes }
    // A shared copy the render no longer writes leaves the manifest with its file (#1248).
    if (report.releasedHashes?.length) {
      const released = new Set(report.releasedHashes)
      next.fileHashes = Object.fromEntries(Object.entries(next.fileHashes ?? before.manifest.fileHashes ?? {}).filter(([path]) => !released.has(path)))
    }
    const manifestChanged = await persist(root, before, next)
    if (params.refreshSettings && !report.conflicts.length && !params.adoption && configuredAgents.includes('claude-code')) await mergeCaptureSettings(root, report, next.workflow?.tool)
    let localStateChanged = false
    if (git) {
      const promoted = new Set(Object.keys(report.fileHashes))
      localStateChanged = await persistLocal(git, local, {
        ...local,
        fileHashes: Object.fromEntries(Object.entries(local.fileHashes).filter(([path]) => !promoted.has(path))),
        ...(local.pendingFileHashes ? { pendingFileHashes: Object.fromEntries(Object.entries(local.pendingFileHashes).filter(([path]) => !promoted.has(path))) } : {})
      })
      const cleanup = await removeLocalAgentExcludes(root, Object.keys(report.fileHashes))
      report.warnings.push(...cleanup.warnings)
    }
    return { scope: 'shared', configuredAgents: union(configuredAgents, local.agents), sharedAgents: configuredAgents, localAgents: local.agents, report, manifestChanged, localStateChanged }
  } catch (error) {
    primaryFailure = error
    if (error instanceof AgentInstructionsError) {
      partialReport = error.report
      throw error
    }
    if (params.adoption && partialReport) throw adoptionFailure('shared', partialReport, error)
    throw error
  } finally {
    await releaseLock(lock, lockPath, partialReport, primaryFailure)
  }
}

/**
 * A shared refresh also wires the Claude Code hooks that capture every routed delegation (#1035) and
 * the permission to read and mark them. `.claude/settings.json` is project-owned: the hooks are merged
 * into what it holds, never written over it, and a link or an unreadable file is a warning, not a failure.
 */
async function mergeCaptureSettings(root: string, report: AgentInstructionsReport, tool: string | undefined): Promise<void> {
  try {
    // The merge `sf update` runs too (#935): a link or text that is not JSON is left as it is, with a proposal beside it.
    // A refresh also takes away the pre-release rules the harness keeps asking (each one is named in a warning); `sf update` never does.
    const result = await syncHarnessSettings(root, '.', { revoke: true, tool })
    if (result.status === 'created' || result.status === 'merged') report.written.push(result.path)
    for (const line of summarizeHarnessSettings([result])) if (line.needsAttention) report.warnings.push(line.text)
  } catch (error) {
    report.warnings.push(`.claude/settings.json: ${error instanceof Error ? error.message : String(error)}; the delegation capture and guard hooks were not added.`)
  }
  // The CLI's own repository also keeps the scaffold templates current (#1486); any other project has none.
  try {
    const templates = await syncScaffoldSettingsTemplates(root)
    report.written.push(...templates.written)
    report.warnings.push(...templates.warnings)
  } catch (error) {
    report.warnings.push(`scaffold settings templates: ${error instanceof Error ? error.message : String(error)}; they were left as they are.`)
  }
}

export async function enableAgents(params: SupportParams & { agents: string[] }): Promise<AgentSupportResult> {
  resolveScope(params.scope)
  validateAgents(params.agents)
  return apply({ ...params, mode: 'add' }, params.agents)
}

/** Replace only the selected scope's declaration; retained artifacts are never deleted. */
export async function replaceAgents(params: SupportParams & { agents: string[] }): Promise<AgentSupportResult> {
  resolveScope(params.scope)
  validateAgents(params.agents)
  return apply({ ...params, mode: 'replace' }, params.agents)
}

export async function refreshAgents(params: SupportParams): Promise<AgentSupportResult> {
  return apply({ ...params, refreshSettings: true })
}

interface LocalAgentState {
  version: 1
  agents: HarnessAgent[]
  fileHashes: Record<string, string>
  /** Recovery intent only, never a claim that an agent or file was installed. */
  pendingFileHashes?: Record<string, string>
}
const emptyLocalState = (): LocalAgentState => ({ version: 1, agents: [], fileHashes: {} })
const union = (...sets: HarnessAgent[][]): HarnessAgent[] => AGENTS.filter((agent) => sets.some((set) => set.includes(agent)))
const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const statePath = (git: GitAgentScope): string => join(git.gitDir, 'saasfoundry', 'agents.json')

async function optionalGitScope(root: string): Promise<GitAgentScope | undefined> {
  try {
    return await inspectGitAgentScope(root)
  } catch (error) {
    if (error instanceof NotGitRepositoryError || (error instanceof Error && error.message.startsWith('Run agent configuration from the Git checkout root:'))) return undefined
    throw error
  }
}

async function readLocalState(git: GitAgentScope): Promise<LocalAgentState> {
  if (!(await regularPath(git.gitDir, 'saasfoundry/agents.json', 'file', false))) return emptyLocalState()
  let state: unknown
  try {
    state = JSON.parse(await readFile(statePath(git), 'utf8'))
  } catch {
    throw new Error('Invalid private agent inventory JSON; existing configuration was preserved.')
  }
  const validHashes = (value: unknown): boolean =>
    isObject(value) &&
    !Object.entries(value).some(
      ([path, hash]) =>
        !(['CLAUDE.md', CLAUDE_CODE_RULE_PATH, CODEX_HOOKS_PATH, ...getSharedAgentEntrypoints()].includes(path) || /^\.agents\/skills\/[a-zA-Z0-9_.\/-]+$/.test(path) || TIER_AGENT_PATH.test(path)) ||
        path.split('/').includes('..') ||
        typeof hash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(hash)
    )
  if (
    !isObject(state) ||
    state.version !== 1 ||
    !Array.isArray(state.agents) ||
    state.agents.some((agent) => !AGENTS.includes(agent)) ||
    !validHashes(state.fileHashes) ||
    (state.pendingFileHashes !== undefined && !validHashes(state.pendingFileHashes))
  ) {
    throw new Error('Invalid private agent inventory; expected version 1, known agents and safe file baselines.')
  }
  return state as unknown as LocalAgentState
}

async function persistLocal(git: GitAgentScope, before: LocalAgentState, next: LocalAgentState): Promise<boolean> {
  if (JSON.stringify(await readLocalState(git)) !== JSON.stringify(before)) throw new Error('Private agent inventory changed concurrently; retry with current configuration.')
  if (JSON.stringify(before) === JSON.stringify(next)) return false
  const path = statePath(git)
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(next, null, 2) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    await regularPath(git.gitDir, 'saasfoundry/agents.json', 'file', false)
    if (JSON.stringify(await readLocalState(git)) !== JSON.stringify(before)) throw new Error('Private agent inventory changed before saving; retry setup.')
    await rename(temp, path)
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
  return true
}

/** Fail on differently cased names, even on case-insensitive filesystems. */
async function checkLocalPath(root: string, path: string): Promise<Buffer | undefined> {
  const parts = path.split('/')
  let current = root
  for (let i = 0; i < parts.length; i++) {
    const names = await readdir(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    if (names.some((name) => name !== parts[i] && name.toLowerCase() === parts[i].toLowerCase())) throw new Error(`Case-colliding local target: ${path}`)
    current = join(current, parts[i])
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new Error(`Unsafe local target (link or wrong file type): ${path}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  return readFile(current)
}

async function applyLocal(params: SupportParams, requested?: HarnessAgent[]): Promise<AgentSupportResult> {
  const root = resolve(params.targetPath)
  const { before, source, scaffolded } = await inspect(root)
  const git = await inspectGitAgentScope(root, { requireLocalSetup: true })
  const local = await readLocalState(git)
  const sharedAgents = configured(before.manifest, source, scaffolded)
  const mode = params.mode ?? 'add'
  const localAgents = selectAgents(local.agents, requested, mode)
  const effective = union(sharedAgents, localAgents)
  const plan = await planAgentInstructions({
    targetPath: root,
    agents: effective,
    manifest: before.manifest,
    referenceOnly: params.adoption || recordsReferenceOnlyBridge(local.fileHashes)
  })
  const report: AgentInstructionsReport = { written: [], unchanged: [], conflicts: [], warnings: [...plan.warnings], fileHashes: {} }
  const writable: { file: AgentInstructionFile; before?: Buffer }[] = []
  const owned: Record<string, string> = {}
  const trackedPaths = new Set(git.trackedPaths)
  const foldedTracked = new Map<string, Set<string>>()
  for (const path of trackedPaths) {
    const key = path.toLowerCase()
    const names = foldedTracked.get(key) ?? new Set<string>()
    names.add(path)
    foldedTracked.set(key, names)
  }
  const unsafeEntries = new Set(git.trackedEntries.filter((entry) => entry.stage !== 0 || entry.mode === '120000').map((entry) => entry.path))
  // Whole-plan preflight is completed before excludes, locks, inventory or any
  // discovery files are created. Tracked content is a dependency, never owned.
  for (const file of plan.files) {
    const current = await checkLocalPath(root, file.path)
    const tracked = trackedPaths.has(file.path)
    const matchingNames = foldedTracked.get(file.path.toLowerCase())
    const parts = file.path.toLowerCase().split('/')
    const aliases =
      (matchingNames !== undefined && (matchingNames.size > 1 || !matchingNames.has(file.path))) || parts.slice(0, -1).some((_, index) => foldedTracked.has(parts.slice(0, index + 1).join('/')))
    const unsafeIndex = unsafeEntries.has(file.path)
    if (aliases || unsafeIndex || (tracked && (!current || !current.equals(file.content)))) {
      report.conflicts.push(file.path)
      report.warnings.push(`${file.path}: tracked target cannot be changed by local setup; use shared scope or reconcile it first.`)
      continue
    }
    const ownedCurrent = current && (local.fileHashes[file.path] === hash(current) || local.pendingFileHashes?.[file.path] === hash(current))
    if (current?.equals(file.content)) {
      report.unchanged.push(file.path)
      if (!tracked && before.manifest.fileHashes?.[file.path] !== hash(current) && ownedCurrent) owned[file.path] = hash(current)
    } else if (current && !ownedCurrent) {
      report.conflicts.push(file.path)
      report.warnings.push(`${file.path}: existing untracked content is user-owned; local setup left the project unchanged.`)
    } else {
      writable.push({ file, before: current })
      owned[file.path] = hash(file.content)
    }
  }
  if (params.preview) {
    report.written = writable.map(({ file }) => file.path)
    report.fileHashes = owned
  }
  if (report.conflicts.length || params.preview)
    return {
      previewPlan: params.preview ? plan : undefined,
      fingerprint: hash(Buffer.from(JSON.stringify({ manifest: before.content, local, index: git.trackedEntries, head: git.headPaths, planned: planDigest(plan) }))),
      scope: 'local',
      configuredAgents: union(sharedAgents, local.agents),
      sharedAgents,
      localAgents: local.agents,
      report,
      manifestChanged: false,
      localStateChanged: false
    }
  const currentGit = await inspectGitAgentScope(root)
  if (
    JSON.stringify(currentGit.trackedEntries) !== JSON.stringify(git.trackedEntries) ||
    (await snapshot(root)).content !== before.content ||
    JSON.stringify(await readLocalState(git)) !== JSON.stringify(local)
  )
    throw new Error('Project state changed during local preflight; no setup was applied. Retry.')
  await mkdir(dirname(statePath(git)), { recursive: true })
  const lockPath = join(dirname(statePath(git)), 'agents.lock')
  const lock = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('Another local agent setup holds agents.lock; retry when it finishes.')
    throw error
  })
  let primaryFailure: unknown
  try {
    const verifiedPlan = await params.verify?.()
    if (verifiedPlan && planDigest(plan) !== planDigest(verifiedPlan)) throw new Error('Instruction plan changed during local preflight; generate a fresh preview.')
    const lockedGit = await inspectGitAgentScope(root)
    if (
      JSON.stringify(lockedGit.trackedEntries) !== JSON.stringify(git.trackedEntries) ||
      JSON.stringify(lockedGit.headPaths) !== JSON.stringify(git.headPaths) ||
      (await snapshot(root)).content !== before.content ||
      JSON.stringify(await readLocalState(git)) !== JSON.stringify(local)
    ) {
      throw new Error('Project state changed before acquiring the local setup lock; retry with current state.')
    }
    // A later refresh must not expose or delete artifacts retained after a
    // replacement. Local ownership is independent from the selected declaration;
    // shared promotion is the only operation that releases these exclusions.
    const retainedOwned = { ...local.fileHashes, ...local.pendingFileHashes, ...owned }
    const noLongerOwned: string[] = []
    if (Object.keys(retainedOwned).length) {
      const excludes = await configureLocalAgentExcludes(root, Object.keys(retainedOwned))
      report.warnings.push(...excludes.warnings)
    }
    // Journal expected outputs before writing: if the process stops, the next
    // attempt can identify only exact generated bytes, without adopting user files.
    // Successful fileHashes and configured agents remain unchanged until completion.
    let journal = local
    let journalChanged = false
    if (writable.length) {
      journal = { ...local, pendingFileHashes: { ...local.pendingFileHashes, ...Object.fromEntries(writable.map(({ file }) => [file.path, hash(file.content)])) } }
      journalChanged = await persistLocal(git, local, journal)
    }
    for (const item of writable) {
      const current = await checkLocalPath(root, item.file.path)
      if (item.before ? !current?.equals(item.before) : current !== undefined) throw new Error(`Local target changed after preflight: ${item.file.path}. Retry setup.`)
      await safeWriteAgentFile(root, item.file.path, item.file.content, item.file.mode, current)
      report.written.push(item.file.path)
    }
    report.fileHashes = owned
    const finalized = await persistLocal(git, journal, { version: 1, agents: localAgents, fileHashes: retainedOwned })
    if (noLongerOwned.length) {
      const cleanup = await removeLocalAgentExcludes(root, noLongerOwned)
      report.warnings.push(...cleanup.warnings)
    }
    const localStateChanged = journalChanged || finalized
    return { scope: 'local', configuredAgents: effective, sharedAgents, localAgents, report, manifestChanged: false, localStateChanged }
  } catch (error) {
    primaryFailure = error
    if (params.adoption) throw adoptionFailure('local', report, error)
    throw error
  } finally {
    await releaseLock(lock, lockPath, report, primaryFailure)
  }
}

function adoptionFailure(scope: string, report: AgentInstructionsReport, cause: unknown): Error {
  return Object.assign(new Error(`The ${scope} adoption stopped before completion. Inspect the partial report and generate a fresh preview before retrying.`), {
    report,
    recovery: 'Original instructions remain protected. Exact generated files can be reused; reconcile changed files before retry. Configuration may have been saved if only the final cleanup failed.',
    cause
  })
}

function planDigest(plan: AgentInstructionPlan): string {
  return hash(Buffer.from(JSON.stringify(plan.files.map((file) => [file.path, file.mode, hash(file.content)]))))
}

async function releaseLock(lock: Awaited<ReturnType<typeof open>>, path: string, report?: AgentInstructionsReport, primaryFailure?: unknown): Promise<void> {
  let cleanupFailure: unknown
  try {
    await lock.close()
  } catch (error) {
    cleanupFailure = error
  }
  try {
    await unlink(path)
  } catch (error) {
    cleanupFailure ??= error
  }
  if (!cleanupFailure) return
  const warning = 'Agent setup lock cleanup failed. Inspect the lock before retrying; do not remove a lock held by another running setup.'
  report?.warnings.push(warning)
  if (!primaryFailure)
    throw Object.assign(new Error(warning), {
      report,
      recovery: 'Files or inventory may already be saved; inspect the report and generate a fresh preview after resolving the lock.',
      cause: cleanupFailure
    })
}
