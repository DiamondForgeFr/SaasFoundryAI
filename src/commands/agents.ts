import { Command } from 'commander'
import { AGENT_REGISTRY_VERSION, declaredAgents, getAgentIds, getSkillDirectory, listAgentProfiles } from '../harness/agent-registry'
import { clearDelegation, type DelegationRecord, enableAgents, readAgentSupport, readDelegation, recordDelegation, refreshAgents, replaceAgents } from '../harness/agent-support'
import type { DelegationState } from '../harness/delegation'
import { delegationCommitAdvice, readBranchProtection } from '../harness/branch-protection'
import { readManifest } from '../utils'
import { applyAgentAdoption, planAgentAdoption } from '../harness/agent-adoption'
import { collectAgentDiagnostics, type DiagnosticCheck } from '../harness/agent-diagnostics'
import { readProjectRouting } from '../harness/project-routing'
import { COMPLEXITIES, NATURES, type Complexity, type Nature } from '../harness/delegation-ledger'
import { getRoutingGrid, isRoutingProvider, noRoutedAgentError, parseRoutingProvider, parseTaskKind, ROUTING_PROVIDERS, TASK_KINDS, tierRank, type RoutingProvider } from '../harness/routing-grid'
import { describeReplaced } from '../harness/routing-local'
import { issueRoutes, loadRoutingState, type IssuedRoute } from '../harness/routing-runtime'
import { aliasAdvice, aliasSpecs, aliasStatus, readAliasPool, type AliasAdvice, type AliasPool } from '../harness/kimi-alias-pool'
import { resolveRouteFacts, type RouteFacts } from '../harness/ticket-labels'
import { registerGuardCommand } from './agents.guard'
import { registerKimiPoolCommands } from './agents.kimi-pool'
import { registerOutcomeCommands } from './agents.outcome'
import { registerRoutingCommands } from './agents.routing'
import { registerShellGuardCommand } from './agents.shell-guard'
import { errorPayload, exitCodeOf, parseTicketArgument } from './agents.shared'
import { showTicket } from '../workflow/ticket-key'

interface AgentCommandOptions {
  json?: boolean
  scope?: string
  apply?: boolean
  plan?: string
  mode?: string
  checkRuntime?: boolean
  task?: string
  provider?: string
  /** `--no-trial` makes it false: answer the routed tier even when a bounded trial of the cheaper one is due. */
  trial?: boolean
  /** Issue a route record: an id the delegate echoes, which also reserves a trial. */
  record?: boolean
  ticket?: string
  complexity?: string
  nature?: string
  retryOf?: string
}

/**
 * Resolve a task kind against the shipped grid and the project's overrides. Works outside a
 * managed project (shipped grid, both routed agents); a manifest that cannot be read fails closed.
 */
async function routeTask(options: AgentCommandOptions): Promise<void> {
  const kind = parseTaskKind(options.task)
  const root = process.cwd()
  const project = await readProjectRouting(root, { validate: false })
  const harness = project.manifest?.modules?.harness
  let providers: RoutingProvider[]
  if (options.provider !== undefined) {
    providers = [parseRoutingProvider(options.provider)]
  } else if (harness) {
    // A harness without an agent declaration is the legacy Claude Code setup.
    const declared = declaredAgents(harness.agents)
    providers = declared.filter(isRoutingProvider)
    if (!providers.length) throw noRoutedAgentError(declared)
  } else {
    providers = [...ROUTING_PROVIDERS]
  }
  // The clone's own automatic moves and its trials come from the ledger: a damaged one is reported, not fatal.
  const state = await loadRoutingState(root, {
    project,
    onDamaged: (message) => process.stderr.write(`Warning: the delegation history could not be read, so the route is the shared one (${message})\n`),
    onSkipped: (notice) => process.stderr.write(`Notice: ${notice}\n`)
  })
  if (!options.record && (options.ticket !== undefined || options.complexity !== undefined || options.nature !== undefined || options.retryOf !== undefined)) {
    throw new Error('--ticket, --complexity, --nature and --retry-of describe the route record: add --record.')
  }
  if (options.complexity !== undefined && !(COMPLEXITIES as readonly string[]).includes(options.complexity)) throw new Error(`--complexity must be one of ${COMPLEXITIES.join(', ')}.`)
  if (options.nature !== undefined && !(NATURES as readonly string[]).includes(options.nature)) throw new Error(`--nature must be one of ${NATURES.join(', ')}.`)
  if (options.retryOf !== undefined && !/^[0-9a-f]{20}$/.test(options.retryOf)) throw new Error('--retry-of must be a route or run id (20 hex characters).')
  if (options.record && providers.length > 1) {
    throw new Error(`A route record is for one coding agent: pass --provider ${providers.join(' or ')} (the agent that will run the delegation).`)
  }
  // The ticket says what the delegation is about (#1105): a value the flags leave out is read from its labels, before
  // the ledger lock is taken. The documented form of the command names no `--complexity`, and every record made that
  // way used to say "unknown". A label that cannot be read is said on stderr, and never holds the delegation up.
  const ticket = (await parseTicketArgument(options.ticket, '--ticket')) ?? null
  const facts: RouteFacts | undefined = options.record
    ? await resolveRouteFacts(root, { ticket, complexity: options.complexity as Complexity | undefined, nature: options.nature as Nature | undefined })
    : undefined
  for (const warning of facts?.warnings ?? []) process.stderr.write(`Warning: ${warning}\n`)
  const routes = await issueRoutes(state, kind, providers, {
    record: options.record === true,
    trial: options.trial !== false,
    ticket,
    complexity: facts?.complexity ?? null,
    nature: facts?.nature ?? null,
    retryOf: options.retryOf ?? null
  })
  // A host that binds no model in its agent file (Kimi Code) names an alias per route: the developer's pool is read to say
  // whether the alias is declared, and never written (FR-MAH-022).
  const pool = routes.some((route) => route.alias) ? await readAliasPool() : undefined
  writeAliasAdvice(routes, pool)
  if (options.json) {
    const grid = getRoutingGrid()
    const recorded = facts ? { complexity: facts.complexity, complexitySource: facts.complexitySource, nature: facts.nature, natureSource: facts.natureSource } : {}
    const withPool = routes.map((route) => (route.alias && pool ? { ...route, aliasPool: aliasStatus(pool, route.alias) } : route))
    process.stdout.write(JSON.stringify({ routeVersion: 2, gridVersion: grid.gridVersion, gridUpdated: grid.updated, kind, routes: withPool, ...recorded }, null, 2) + '\n')
    return
  }
  // What the record carries about the ticket goes before the route lines: the route line ends the output, as it always did.
  if (facts && ticket !== null) {
    const source = (from: RouteFacts['complexitySource']) => (from === 'label' ? 'from the ticket label' : 'from the flag')
    const recorded = [
      facts.complexity ? `complexity ${facts.complexity} (${source(facts.complexitySource)})` : 'complexity unknown',
      ...(facts.nature ? [`nature ${facts.nature} (${source(facts.natureSource)})`] : [])
    ]
    process.stdout.write(`Ticket ${showTicket(ticket)}: ${recorded.join(', ')}.\n`)
  }
  for (const route of routes) {
    const evidence = route.retry
      ? `retry of ${route.retry.of} on the tier above ${route.retry.from}, never a trial`
      : route.trial
        ? `${route.effectiveTier && tierRank(route.tier) > tierRank(route.effectiveTier) ? 'trial of a new stronger candidate above' : 'trial of the tier below'} ${route.effectiveTier}, a bounded sample of the kind's runs: record its outcome`
        : route.adjustment
          ? `${route.adjustment.action} from ${route.adjustment.from} on ${route.adjustment.at.slice(0, 10)} — ${route.adjustment.rule}`
          : route.evidence
            ? route.evidence.status === 'measured'
              ? `measured${route.evidence.measuredOn ? ` on ${route.evidence.measuredOn}` : ''}: ${route.evidence.source}, score ${route.evidence.score}, $${route.evidence.costPerTaskUsd} per task`
              : `provisional: ${route.evidence.note}`
            : 'project choice, no shipped evidence'
    const label = route.trial ? `${route.source}, trial` : route.source
    const id = route.routeId ? ` route=${route.routeId}` : ''
    const alias = route.alias ? `, alias ${route.alias}` : ''
    // A family alias (`opus`) is the version of the family the host resolves: the version the last run of a tier that names it ran on is said when this clone's ledger knows one (#1516).
    const ran = route.lastVersion ? ` (last run on ${route.lastVersion})` : ''
    // A move of this clone that is not applied any more says why, so the change of route is not a surprise. Reset also undoes an earlier move that still applies.
    const lapsed = route.lapsed
      ? `; the move to ${route.lapsed.tier} of ${route.lapsed.at.slice(0, 10)} lapsed (${describeReplaced(route.lapsed.replaced)}; sf agents routing reset ${route.kind} ${route.source === 'auto' ? 'undoes every move of the kind' : 'clears it'})`
      : ''
    process.stdout.write(`${route.kind} → ${route.tier} (${label}) ${route.provider}: ${route.candidate.model}${ran}, effort ${route.candidate.effort}${alias} — ${evidence}${lapsed}${id}\n`)
    if (route.excluded)
      process.stderr.write(`Warning: ${route.provider} ${route.candidate.model} (${route.candidate.effort}) is on the exclusion list for ${route.kind}: public scores collapse there.\n`)
  }
}

/**
 * What a route says about the model alias of a host that binds the model per call, on stderr. A route only reads the pool of
 * the developer's Kimi Code configuration: an alias it does not declare names `sf agents kimi-pool install`, which writes it
 * (#1331), and the snippet stays for the case the install refuses.
 */
function writeAliasAdvice(routes: readonly IssuedRoute[], pool: AliasPool | undefined): void {
  if (!pool) return
  for (const route of routes) {
    if (!route.alias) continue
    const advice = aliasAdvice(pool, [{ alias: route.alias, model: route.candidate.model, effort: route.candidate.effort, tiers: [route.tier] }])
    for (const warning of advice.warnings) process.stderr.write(`Warning: ${warning}\n`)
    if (!advice.snippet) continue
    const cause =
      aliasStatus(pool, route.alias) === 'unknown'
        ? `sf cannot tell whether the model alias ${route.alias} is declared in ${pool.source}`
        : `the model alias ${route.alias} is not declared in ${pool.source}, so a Kimi Code Agent call with it fails`
    process.stderr.write(`Warning: ${cause}. Declare it with sf agents kimi-pool install (it backs up the file, shows the change and asks first), or paste this by hand:\n${advice.snippet}`)
  }
}

/**
 * The Kimi Code aliases the declared tier agents need, once a setup command wrote them: a warning that carries the TOML to
 * paste when the developer's pool lacks one, so an `sf agents refresh` ends with what to do, not with a delegation that fails.
 */
async function kimiAliasWarnings(configuredAgents: readonly string[], conflicts: readonly string[]): Promise<string[]> {
  // A refused setup wrote no tier agent: nothing yet asks for an alias.
  if (!configuredAgents.includes('kimi') || conflicts.length) return []
  try {
    const specs = aliasSpecs((await readManifest(process.cwd()))?.modules?.harness?.routing)
    const pool = await readAliasPool()
    const advice: AliasAdvice = aliasAdvice(pool, specs)
    const aliases = advice.needed.map((spec) => spec.alias).join(', ')
    return [
      ...advice.warnings,
      ...(advice.snippet
        ? [
            `Kimi Code model aliases of the sf-<tier> agents to declare in ${pool.source}: ${aliases}. A delegation that passes an alias which is not declared fails. Run sf agents kimi-pool install to declare them (it backs up the file and asks first), or paste this by hand:\n${advice.snippet.trimEnd()}`
          ]
        : [])
    ]
  } catch (error) {
    return [`Kimi Code model aliases not checked: ${error instanceof Error ? error.message : String(error)}`]
  }
}

const DELEGATION_ACTIONS = ['allow', 'decline', 'status', 'clear']

function describeDelegation(state: DelegationState): string {
  if (state.ticketDelivery === 'unavailable') return `Ticket delivery delegation: unavailable (${state.reason}).`
  if (state.ticketDelivery === 'not-asked')
    return 'Ticket delivery delegation: not asked yet. Ask the developer once, then record the answer with sf agents delegation allow or sf agents delegation decline.'
  const origin = state.source === 'local' ? 'local override' : 'shared'
  const decided = `Ticket delivery delegation: ${state.ticketDelivery} (${origin}, decided ${state.decidedAt}).`
  const meaning = state.ticketDelivery === 'allowed' ? 'The session hands each ticket to a background agent in its own worktree.' : 'The session delivers tickets itself, one after the other.'
  const team = state.source === 'local' ? ` The shared team default is ${state.shared.ticketDelivery}${state.shared.decidedAt ? ` (decided ${state.shared.decidedAt})` : ''}.` : ''
  return `${decided} ${meaning}${team}`
}

/** What a repeated or clearing command tells the developer, per scope. */
async function describeRecord(result: DelegationRecord, action: string, targetPath: string): Promise<string> {
  if (action === 'clear') return result.changed ? 'Removed the local override: the shared answer applies again.' : 'There was no local override to remove.'
  if (!result.changed) return result.scope === 'local' ? 'Already recorded in this clone; nothing changed.' : 'Already recorded; .saasfoundry.json is unchanged.'
  if (result.scope === 'local') return 'Recorded for this clone only, in its Git directory (never tracked): it overrides the shared team default here.'
  const hidden = result.source === 'local' ? ' A local override on this clone still wins here: remove it with sf agents delegation clear.' : ''
  // A direct commit on a protected working branch would push past its required checks (#1124).
  const branch = (await readManifest(targetPath))?.workflow?.workingBranch
  const advice = delegationCommitAdvice(await readBranchProtection({ targetPath, branch }), branch)
  return `Recorded in .saasfoundry.json as the shared team default: ${advice}${hidden}`
}

/**
 * Read or record the consent to delegate ticket delivery (#1026). The shared answer
 * (`modules.harness.delegation`) is the team's default; `--scope local` records a clone's own
 * override in its Git directory.
 */
async function delegationConsent(action: string | undefined, options: AgentCommandOptions): Promise<void> {
  if (action === undefined || !DELEGATION_ACTIONS.includes(action)) throw new Error(`Choose what to do with the delegation consent: sf agents delegation <${DELEGATION_ACTIONS.join('|')}>.`)
  const targetPath = process.cwd()
  let record: DelegationRecord | undefined
  if (action === 'clear') record = await clearDelegation({ targetPath, scope: options.scope })
  else if (action !== 'status') record = await recordDelegation({ targetPath, ticketDelivery: action === 'allow' ? 'allowed' : 'declined', scope: options.scope })
  const result: DelegationState = record ?? (await readDelegation(targetPath))
  if (options.json) {
    process.stdout.write(JSON.stringify({ delegationVersion: 1, ...result, ...(record ? { scope: record.scope, changed: record.changed } : {}) }, null, 2) + '\n')
    return
  }
  process.stdout.write(describeDelegation(result) + '\n')
  if (record) process.stdout.write((await describeRecord(record, action, targetPath)) + '\n')
}

async function adoptAgents(agents: string[], options: AgentCommandOptions): Promise<void> {
  if (options.apply && !options.plan) throw new Error("Applying adoption requires the reviewed plan ID: rerun with '--apply --plan <id>'.")
  if (!options.apply && options.plan) throw new Error("'--plan' is only valid with '--apply'. Preview adoption without either flag first.")

  if (options.apply) {
    const result = await applyAgentAdoption({ targetPath: process.cwd(), agents, scope: options.scope, mode: options.mode, planId: options.plan! })
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    else {
      process.stdout.write(`Adoption applied in ${result.scope} scope.\n`)
      process.stdout.write(`Effective agents: ${result.configuredAgents.join(', ') || '(none recorded)'}\n`)
      process.stdout.write(`${result.report.written.length} files written, ${result.report.unchanged.length} unchanged, ${result.report.conflicts.length} conflicts.\n`)
      for (const warning of result.report.warnings) process.stderr.write(`Warning: ${warning}\n`)
      for (const conflict of result.report.conflicts) process.stderr.write(`Conflict: ${conflict}\n`)
    }
    if (result.report.conflicts.length) process.exitCode = 1
    return
  }

  const plan = await planAgentAdoption({ targetPath: process.cwd(), agents, scope: options.scope, mode: options.mode })
  if (options.json) process.stdout.write(JSON.stringify(plan, null, 2) + '\n')
  else {
    process.stdout.write(`Adoption preview (${plan.scope} scope)\n`)
    process.stdout.write(`Mode: ${plan.mode}\n`)
    process.stdout.write(`Source: ${plan.source}\n`)
    process.stdout.write('Inventory:\n')
    for (const entry of plan.inventory) process.stdout.write(`  ${entry.kind}: ${entry.path}\n`)
    process.stdout.write('Files:\n')
    for (const file of plan.files) process.stdout.write(`  ${file.action}: ${file.path}\n`)
    if (!plan.files.length) process.stdout.write('  (none)\n')
    if (plan.prerequisites.length) {
      process.stdout.write('Prerequisites:\n')
      for (const prerequisite of plan.prerequisites) process.stdout.write(`  - ${prerequisite}\n`)
    }
    if (plan.warnings.length) {
      process.stdout.write('Warnings:\n')
      for (const warning of plan.warnings) process.stdout.write(`  - ${warning}\n`)
    }
    if (plan.conflicts.length) {
      process.stdout.write('Conflicts:\n')
      for (const conflict of plan.conflicts) process.stdout.write(`  - ${conflict}\n`)
    }
    if (plan.canApply) {
      const mode = plan.mode === 'replace' ? ' --mode replace' : ''
      process.stdout.write(`Apply this exact plan: sf agents adopt ${plan.requestedAgents.join(' ')} --scope ${plan.scope}${mode} --apply --plan ${plan.planId}\n`)
    } else process.stdout.write('This plan cannot be applied until its prerequisites and conflicts are resolved.\n')
  }
}

function writeDiagnosticCheck(check: DiagnosticCheck, indent = ''): void {
  process.stdout.write(`${indent}[${check.status}] ${check.id}\n`)
  process.stdout.write(`${indent}  Evidence: ${check.summary}\n`)
  if (check.remediation) process.stdout.write(`${indent}  Remediation: ${check.remediation}\n`)
}

async function doctorAgents(agents: string[], options: AgentCommandOptions): Promise<void> {
  const report = await collectAgentDiagnostics(process.cwd(), {
    ...(agents.length ? { agents } : {}),
    checkRuntime: options.checkRuntime === true
  })
  if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  else {
    process.stdout.write('Agent diagnostics (read-only)\n')
    process.stdout.write('These checks do not assure runtime activation, native instruction or skill loading, hook execution, authentication, permissions, delegation, or workflow execution.\n')
    process.stdout.write('\nProject checks\n')
    for (const check of report.checks) writeDiagnosticCheck(check, '  ')
    for (const agent of report.agents) {
      process.stdout.write(`\n${agent.id}\n`)
      for (const check of agent.checks) writeDiagnosticCheck(check, '  ')
    }
    if (report.initialization.length) {
      process.stdout.write('\nInitialization required\n')
      for (const instruction of report.initialization) process.stdout.write(`  - ${instruction}\n`)
    }
  }
  if ([...report.checks, ...report.agents.flatMap((agent) => agent.checks)].some((check) => check.status === 'failed')) process.exitCode = 1
}

export async function agentsCommand(
  action: 'enable' | 'replace' | 'refresh' | 'list' | 'catalog' | 'adopt' | 'doctor' | 'route' | 'delegation',
  agents: string[] = [],
  options: AgentCommandOptions = {}
): Promise<void> {
  try {
    if (action === 'delegation') {
      await delegationConsent(agents[0], options)
      return
    }
    if (action === 'adopt') {
      await adoptAgents(agents, options)
      return
    }
    if (action === 'doctor') {
      await doctorAgents(agents, options)
      return
    }
    if (action === 'route') {
      await routeTask(options)
      return
    }
    if (action === 'catalog') {
      const profiles = listAgentProfiles()
      if (options.json) process.stdout.write(JSON.stringify({ registryVersion: AGENT_REGISTRY_VERSION, runtime: 'not-checked', profiles }, null, 2) + '\n')
      else {
        process.stdout.write('Agent tool profiles (runtime capabilities are not checked):\n')
        for (const profile of profiles) process.stdout.write(`${profile.id}: ${profile.displayName} — ${profile.instructionFile}, skills in ${getSkillDirectory(profile.id)}\n`)
        process.stdout.write('Use --json for declared support, sources and limitations. Delegation tiers per task kind: sf agents route --task <kind>.\n')
      }
      return
    }
    if (action === 'list') {
      const inventory = await readAgentSupport(process.cwd())
      if (options.json) process.stdout.write(JSON.stringify(inventory, null, 2) + '\n')
      else {
        process.stdout.write(`Effective agents: ${inventory.configuredAgents.join(', ') || '(none recorded)'}\n`)
        process.stdout.write(`Shared agents: ${inventory.sharedAgents.join(', ')}\nLocal agents: ${inventory.localAgents.join(', ') || '(none)'}\n`)
        process.stdout.write(`Discovered files: ${JSON.stringify(inventory.discovered)}\nRuntime discovery: not checked\n`)
      }
      return
    }
    const params = { targetPath: process.cwd(), scope: options.scope }
    const result = action === 'enable' ? await enableAgents({ ...params, agents }) : action === 'replace' ? await replaceAgents({ ...params, agents }) : await refreshAgents(params)
    // The tier agents of Kimi Code name no model: say which aliases the developer's own pool still has to declare.
    result.report.warnings.push(...(await kimiAliasWarnings(result.configuredAgents, result.report.conflicts)))
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    else {
      process.stdout.write(`Scope: ${options.scope ?? 'local'}\n`)
      process.stdout.write(`Effective agents: ${result.configuredAgents.join(', ') || '(none recorded)'}\n`)
      process.stdout.write(`${result.report.written.length} files written, ${result.report.unchanged.length} unchanged, ${result.report.conflicts.length} conflicts.\n`)
      // A shared copy the render no longer writes, such as a previous workflow preset's status document (#1248).
      for (const path of result.report.removed ?? []) process.stdout.write(`Removed: ${path} (no longer generated)\n`)
      for (const warning of result.report.warnings) process.stderr.write(`Warning: ${warning}\n`)
      for (const conflict of result.report.conflicts) process.stderr.write(`Conflict: ${conflict}\n`)
    }
    if (result.report.conflicts.length) process.exitCode = 1
  } catch (error) {
    const payload = errorPayload(error)
    if (options.json) process.stdout.write(JSON.stringify(payload) + '\n')
    else {
      process.stderr.write(`Error: ${payload.error}\n`)
      if (payload.report !== undefined) process.stderr.write(`Report: ${JSON.stringify(payload.report, null, 2)}\n`)
      if (payload.recovery !== undefined) process.stderr.write(`Recovery: ${JSON.stringify(payload.recovery, null, 2)}\n`)
    }
    process.exitCode = exitCodeOf(error)
  }
}

export function registerAgentCommands(command: Command): void {
  command
    .command('doctor')
    .description('Diagnose local agent artifacts and declared capabilities without changing the project')
    .argument('[agents...]', getAgentIds().join(', '))
    .option('--check-runtime', 'Check for declared executables in PATH without running them')
    .option('--json', 'Output only the machine-readable diagnostic report')
    .action((agents: string[], options: AgentCommandOptions) => agentsCommand('doctor', agents, options))
  command
    .command('adopt')
    .description('Preview or apply additive agent support to an existing repository')
    .argument('<agents...>', getAgentIds().join(', '))
    .option('--scope <scope>', 'Configuration scope: local (default) or shared', 'local')
    .option('--apply', 'Apply a previously reviewed adoption plan')
    .option('--plan <id>', 'Exact plan ID returned by the preview')
    .option('--mode <mode>', 'Selection mode: add (default) or replace', 'add')
    .option('--json', 'Output only the machine-readable plan or result')
    .action((agents: string[], options: AgentCommandOptions) => agentsCommand('adopt', agents, options))
  command
    .command('catalog')
    .description('List registered tool profiles and declared support without probing runtimes')
    .option('--json', 'Output versioned profile metadata')
    .action((options: AgentCommandOptions) => agentsCommand('catalog', [], options))
  command
    .command('route')
    .description('Resolve the model and effort a delegated task kind runs on, from the shipped grid and project overrides')
    .requiredOption('--task <kind>', TASK_KINDS.join(', '))
    .option('--provider <agent>', ROUTING_PROVIDERS.join(', '))
    .option('--no-trial', 'Answer the routed tier even when a bounded trial of the cheaper tier is due (reading the route for display)')
    .option('--record', 'Issue a route record for a delegation: prints a route id the delegate echoes in its SF-DELEGATION line, and reserves a trial (needs --provider)')
    .option('--ticket <ticket>', 'With --record: the ticket the delegation serves, a number or a key such as PROJ-12')
    .option('--complexity <level>', 'With --record: bug, low, medium, complex (default: the complexity: label of --ticket, read through the workflow tool; a failed read is a warning)')
    .option('--nature <nature>', 'With --record: user-facing, internal, bundled-pr (default: the nature: label of --ticket)')
    .option('--retry-of <id>', 'With --record: the route or run id of the delegation this one retries on a stronger tier after it failed')
    .option('--json', 'Output the versioned route')
    .action((options: AgentCommandOptions) => agentsCommand('route', [], options))
  command
    .command('delegation')
    .description('Read or record the developer consent to delegate ticket delivery to background worktree agents: shared team default, optional local override')
    .argument('<action>', 'allow, decline, status; clear removes the local override')
    .option('--scope <scope>', 'allow/decline: shared (default, the team default in the manifest) or local (this clone only); clear: local')
    .option('--json', 'Output the versioned decision')
    .action((action: string, options: AgentCommandOptions) => agentsCommand('delegation', [action], options))
  command
    .command('enable')
    .description('Add support without disabling other configured agents')
    .argument('<agents...>', getAgentIds().join(', '))
    .option('--scope <scope>', 'Configuration scope: local (default) or shared', 'local')
    .option('--json', 'Output a machine-readable report')
    .action((agents: string[], options: AgentCommandOptions) => agentsCommand('enable', agents, options))
  command
    .command('replace')
    .description("Replace the selected scope's declared agents without deleting existing files")
    .argument('<agents...>', getAgentIds().join(', '))
    .option('--scope <scope>', 'Configuration scope: local (default) or shared', 'local')
    .option('--json', 'Output a machine-readable report')
    .action((agents: string[], options: AgentCommandOptions) => agentsCommand('replace', agents, options))
  command
    .command('refresh')
    .description('Refresh instructions in the selected scope')
    .option('--scope <scope>', 'Configuration scope: local (default) or shared', 'local')
    .option('--json', 'Output a machine-readable report')
    .action((options: AgentCommandOptions) => agentsCommand('refresh', [], options))
  command
    .command('list')
    .description('List configured support and discovered files without probing runtimes')
    .option('--json', 'Output a machine-readable inventory')
    .action((options: AgentCommandOptions) => agentsCommand('list', [], options))
  registerOutcomeCommands(command)
  registerGuardCommand(command)
  registerShellGuardCommand(command)
  registerRoutingCommands(command)
  registerKimiPoolCommands(command)
}
