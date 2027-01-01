import chalk from 'chalk'

import { prReadyGateSummary } from '../ci/pr-ready-gate'
import { describeCliVersion } from '../cli-channel'
import { agentsWith, capabilityLimitation, findAgentProfile, getAgentProfile } from '../harness/agent-registry'
import { CAPTURE_ERROR_WINDOW_DAYS } from '../harness/capture-errors'
import { hookCliText } from '../harness/hook-cli'
import { describeEstimate } from '../harness/model-prices'
import { isAllDefaultLanguages, resolveOutputLanguages } from '../language'
import { localCiGateSummary } from '../local-ci-gate'
import type { WorkflowConfig, WorkflowStatus } from '../types'
import type { StatusCli, StatusDelegation, StatusDependencyScan, StatusLocalCi, StatusMoltenScan, StatusReport, StatusRouting, StatusRoutingState } from './collect'
import { renderLinesAgent, renderLinesHuman } from './lines-render'
import type { Precondition, PreconditionStatus } from './preconditions'
import { releaseChannelOf } from './release-channel'

export interface RenderPayload {
  report: StatusReport
  preconditions: Precondition[]
}

/**
 * The consent to delegate ticket delivery (#1026), on one line a session reads at start-up: the
 * effective answer, which layer it comes from, and when it was given. A clone's own override says
 * what the team's default is, so nobody mistakes one for the other.
 */
export function delegationSummary(delegation: StatusDelegation): string {
  if ('error' in delegation) return `unreadable (${delegation.error})`
  if (delegation.ticketDelivery === 'unavailable') return `unavailable (${delegation.reason})`
  if (delegation.ticketDelivery === 'not-asked') return 'not-asked (ask the developer once, then record it with sf agents delegation allow or decline)'
  const team = delegation.source === 'local' ? `; shared team default: ${delegation.shared.ticketDelivery}` : ''
  return `${delegation.ticketDelivery} (${delegation.source}, ${delegation.decidedAt}${team})`
}

/** The status names of the workflow, in the order and the spelling of the manifest (#1249). */
export function workflowStatusNames(workflow: WorkflowConfig | undefined): string[] {
  const statuses: unknown = workflow?.statuses
  if (!Array.isArray(statuses)) return []
  return statuses
    .map((status: unknown) => (typeof status === 'string' ? status : (status as Partial<WorkflowStatus> | null)?.name))
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
}

/**
 * The workflow on one line (#1249): the tool, then the preset and its statuses in order, so a session reading the
 * session-start report knows whether Human testing exists on this project:
 * `github-projects (SaaSFoundry Solo: Backlog → In progress → AI testing → In review → Done)`.
 */
export function workflowSummary(workflow: WorkflowConfig | undefined): string {
  if (!workflow?.tool || workflow.tool === 'none') return 'none'
  const statuses = workflowStatusNames(workflow)
  const detail = [workflow.template, statuses.length ? statuses.join(' → ') : undefined].filter(Boolean).join(': ')
  return detail ? `${workflow.tool} (${detail})` : workflow.tool
}

/**
 * The grid the routes come from and what the project replaces in it (#933), so a session knows whether
 * the route it gets is the shipped one: `grid v1, 2 overrides (multi-file-feature → plan; tier build for claude-code)`.
 */
function gridSummary(routing: StatusRoutingState): string {
  const { kinds, tiers } = routing.overrides
  const count = kinds.length + tiers.length
  // A tier of a coding agent whose shipped candidates name a family, given a full model id by the project, is **pinned** to that version (#1516). When
  // the catalogue lists a newer version of the family, the line says how to follow the family again: information, not a warning.
  const providerText = (entry: (typeof tiers)[number], provider: string): string => {
    const pin = entry.pinned?.find((pinned) => pinned.provider === provider)
    if (!pin) return provider
    const follow = pin.newer && pin.family ? `; ${pin.newer} is listed, to follow the family write ${pin.family} in its place, then sf agents refresh --scope shared` : ''
    return `${provider} (pinned to ${pin.model}${follow})`
  }
  const named = [
    ...kinds.map((entry) => `${entry.kind} → ${entry.tier}`),
    ...tiers.map((entry) => `tier ${entry.tier}${entry.providers.length ? ` for ${entry.providers.map((provider) => providerText(entry, provider)).join(', ')}` : ''}`)
  ]
  return `grid v${routing.gridVersion}, ${count} override${count === 1 ? '' : 's'}${named.length ? ` (${named.join('; ')})` : ''}`
}

/**
 * The routing of this clone on one line: the grid and the project's overrides (#933), the automatic moves
 * nobody promoted yet, so a session knows the route it gets is not the shipped one, and whether the hooks
 * that record every delegation are in place for each declared coding agent (#1035). The state of the tier
 * agents is a precondition (`tierAgents`), not a part of this line.
 */
export function routingSummary(routing: StatusRouting): string {
  if ('error' in routing) return `unreadable (${routing.error})`
  const named = (entry: (typeof routing.adjustments)[number]) => `${entry.kind} → ${entry.tier} for ${entry.provider}, ${entry.action} on ${entry.at.slice(0, 10)}`
  // A lapsed move routes nothing: it is said apart, so the count is of the moves a route can come from.
  const applied = routing.adjustments.filter((entry) => !entry.lapsed)
  const lapsed = routing.adjustments.filter((entry) => entry.lapsed)
  const moves = [
    applied.length
      ? `${applied.length} local automatic adjustment${applied.length === 1 ? '' : 's'} not promoted (${applied.map(named).join('; ')}; sf agents routing report, promote or reset)`
      : 'shipped grid and shared overrides, no local adjustment',
    ...(lapsed.length ? [`${lapsed.length} lapsed, its tiers run other candidates now (${lapsed.map(named).join('; ')}; sf agents routing reset clears it)`] : [])
  ].join('; ')
  const capture = routing.capture.map((entry) => `${entry.agent} ${CAPTURE_TEXT[entry.state](entry)}`).join('; ')
  return `${gridSummary(routing)}; ${moves}${holdsSummary(routing.holds ?? [])}; ${capture}${guardSummary(routing.guard, routing.shellShape)}${captureErrorsSummary(routing.captureErrors)}${versionlessSummary(routing.versionless)}${estimatedPricesSummary(routing.estimatedPrices)}${notEstimatedPricesSummary(routing.notEstimatedPrices)}${routing.adjustment === 'off' ? '; automatic adjustment off' : ''}`
}

/**
 * The versions of the last 7 days that the price table does not list (#1518), said only when there are some, each with the version whose price stood in
 * for it: their cost is an estimate, shown apart in the report. `; estimated prices: claude-opus-5-7 priced as claude-opus-5-6 (opus), 3 runs of the last 7 days
 * (the price table of this CLI does not list it; sf agents routing report)`.
 */
export function estimatedPricesSummary(entries: StatusRoutingState['estimatedPrices']): string {
  if (!entries?.length) return ''
  const named = entries.map((entry) => `${describeEstimate({ model: entry.version, pricedAs: entry.pricedAs, family: entry.family })}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}`)
  return `; estimated prices: ${named.join('; ')} of the last ${CAPTURE_ERROR_WINDOW_DAYS} days (the price table of this CLI does not list ${entries.length === 1 ? 'it' : 'them'}, so their cost is an estimate: sf agents routing report)`
}

/**
 * The versions of the last 7 days left unpriced because their name is not of the family their tier names (#1518), said only when there are some:
 * `; not estimated: claude-opus-5-7, 2 runs of the last 7 days on a tier of the sonnet family (it is of another family, so unpriced: declare its price in modules.harness.routing.adjust.prices; sf agents routing report)`.
 */
export function notEstimatedPricesSummary(entries: StatusRoutingState['notEstimatedPrices']): string {
  if (!entries?.length) return ''
  const named = entries.map((entry) => `${entry.version}, ${entry.runs} run${entry.runs === 1 ? '' : 's'} of the last ${CAPTURE_ERROR_WINDOW_DAYS} days on a tier of the ${entry.family} family`)
  return `; not estimated: ${named.join('; ')} (${entries.length === 1 ? 'it is' : 'they are'} of another family, so unpriced: declare ${entries.length === 1 ? 'its price' : 'their prices'} in modules.harness.routing.adjust.prices; sf agents routing report)`
}

/**
 * The recent runs of a coding agent that carry no version (#1516), said only when there are some: such a run counts in no window, so the routing
 * learns nothing from it. `; claude-code: 3 of its 5 runs of the last 7 days carry no version, so nothing is learnt from them (sf agents routing report)`.
 */
export function versionlessSummary(entries: StatusRoutingState['versionless']): string {
  if (!entries?.length) return ''
  const named = entries.map((entry) => `${entry.provider}: ${entry.unversioned} of its ${entry.runs} run${entry.runs === 1 ? '' : 's'} of the last ${CAPTURE_ERROR_WINDOW_DAYS} days carry no version`)
  return `; ${named.join('; ')}, so nothing is learnt from them (sf agents routing report)`
}

/**
 * Whether the PreToolUse hook that refuses an agent's own bypass of a guard is in place for each declared coding
 * agent (#1106): `; claude-code guard enforced; codex guard declared (...)`. Said for every agent, like the capture
 * hook: a fail-open hook is acceptable only if its absence is visible. It ends with what the hook does with a shell
 * line that is not one plain command (#1251): `; shell shape: refuse` (the default), `warn` or `off`.
 */
export function guardSummary(guard: StatusRoutingState['guard'], shellShape: StatusRoutingState['shellShape'] = 'refuse'): string {
  if (!guard?.length) return ''
  return `; ${guard.map((entry) => `${entry.agent} ${GUARD_TEXT[entry.state](entry)}`).join('; ')}; shell shape: ${SHELL_SHAPE_TEXT[shellShape]}`
}

const SHELL_SHAPE_TEXT: Record<NonNullable<StatusRoutingState['shellShape']>, string> = {
  refuse: 'refuse',
  warn: 'warn (a chained, substituted or scripted line is flagged, not refused; sf agents shell-guard refuse)',
  off: 'off (the shape of a line is not checked; sf agents shell-guard refuse)'
}

interface HookEntry {
  agent: string
  cli?: string
  cliVersion?: string
}

/**
 * What a declared hook leaves to the host, from the agent's profile (`capabilities.hooks.needsTrust`): a host that
 * runs a project hook only once the developer trusts it says so, naming its own project layer; any other host runs it.
 */
function declaredNote(agent: string): string {
  const profile = findAgentProfile(agent)
  const hooks = profile?.capabilities.hooks
  return profile && hooks?.needsTrust ? `${profile.displayName} runs it once the ${hooks.file.split('/')[0]}/ layer and the hook are trusted` : 'the host runs it'
}

/** The hosts whose hooks the harness installs, as the profiles name them: `Claude Code and Codex`. */
function hookHosts(): string {
  const names = agentsWith('hooks').map((id) => getAgentProfile(id).displayName)
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('')
}

/**
 * The reason a registered agent's profile gives for lacking hooks (FR-MAH-021), without its final period. Undefined for
 * an agent whose profile declares hooks, whose hook is then declared but not enforced, and for an agent nobody registered,
 * which has no profile to give a reason: both keep the "not enforced" wording.
 */
function noHooksReason(agent: string): string | undefined {
  return capabilityLimitation(agent, 'hooks')?.replace(/\.$/, '')
}

const GUARD_TEXT: Record<NonNullable<StatusRoutingState['guard']>[number]['state'], (entry: HookEntry) => string> = {
  enforced: () => 'guard enforced',
  declared: ({ agent }) => `guard declared (${declaredNote(agent)})`,
  'declared-not-runnable': (entry) =>
    `guard hook declared but the CLI it reaches (${hookCliText(entry)}) cannot run sf agents guard (install saasfoundryai-cli in the project, or upgrade the saasfoundryai on the PATH): an agent is not stopped from setting an escape hatch`,
  'declared-outdated-cli': (entry) => `guard hook declared but the CLI it reaches (${hookCliText(entry)}) is older than the project's harness: upgrade it`,
  outdated: () => 'guard hook outdated (run sf agents refresh --scope shared)',
  missing: () => 'guard hook missing (run sf agents refresh --scope shared)',
  'not-enforced': ({ agent }) => {
    const reason = noHooksReason(agent)
    return reason ? `guard unavailable (${reason})` : `guard not enforced (the guard hook is for ${hookHosts()}; an agent here is told to ask the developer, nothing stops it)`
  }
}

/**
 * The failures the capture hooks logged (#1105), said only when there are some: the host discards a hook's output,
 * so this is where a capture that went wrong shows. `; 2 capture errors in 7 days, last 2026-11-06: <message>`.
 */
export function captureErrorsSummary(errors: StatusRoutingState['captureErrors']): string {
  if (!errors || errors.count === 0) return ''
  const last = errors.last ? `, last ${errors.last.at.slice(0, 10)}: ${errors.last.message}` : ''
  return `; ${errors.count} capture error${errors.count === 1 ? '' : 's'} in ${CAPTURE_ERROR_WINDOW_DAYS} days${last}`
}

const CAPTURE_TEXT: Record<StatusRoutingState['capture'][number]['state'], (entry: HookEntry) => string> = {
  enforced: () => 'capture enforced',
  declared: ({ agent }) => `capture declared (${declaredNote(agent)})`,
  'declared-not-runnable': (entry) =>
    `capture hook declared but the CLI it reaches (${hookCliText(entry)}) cannot run sf agents outcome capture (install saasfoundryai-cli in the project, or upgrade the saasfoundryai on the PATH): delegations are not recorded`,
  'declared-outdated-cli': (entry) => `capture hook declared but the CLI it reaches (${hookCliText(entry)}) is older than the project's harness: upgrade it`,
  outdated: () => 'capture hook outdated (run sf agents refresh --scope shared)',
  missing: () => 'capture hook missing (run sf agents refresh --scope shared)',
  'not-enforced': ({ agent }) => {
    const reason = noHooksReason(agent)
    return reason ? `capture unavailable (${reason}; record its delegations with sf agents outcome record)` : 'capture not enforced (record its delegations with sf agents outcome record)'
  }
}

/** Holds that say something (a kind stuck on a failing tier, a tier that costs more) are named; the ordinary waits are counted. */
const NOTABLE_HOLDS = new Set(['top-of-ladder', 'cheaper-tier-costs-more', 'tie-not-faster', 'unpriced', 'over-duration-ceiling'])

function holdsSummary(holds: StatusRoutingState['holds']): string {
  if (!holds.length) return ''
  const notable = holds.filter((hold) => NOTABLE_HOLDS.has(hold.reason))
  const waiting = holds.length - notable.length
  const named = notable.map((hold) => `${hold.kind} (${hold.provider}) held: ${hold.reason} since ${hold.since.slice(0, 10)}`)
  if (waiting) named.push(`${waiting} other kind${waiting === 1 ? '' : 's'} left where ${waiting === 1 ? 'it is' : 'they are'} for now`)
  return `; ${named.join('; ')} (sf agents routing report)`
}

/**
 * The local CI pipeline the project declares (#943), on one line: the runner the heavy validation is picked
 * with and how many jobs it runs. Read from `.molten/project.json`, never run by status.
 */
export function localCiSummary(localCi: StatusLocalCi): string {
  if ('error' in localCi) return `unreadable (${localCi.error})`
  if (localCi.runner === 'npm') return 'npm suite (.molten/project.json declares no CI job)'
  return `MoltenTerm pipeline (${localCi.jobs} job${localCi.jobs === 1 ? '' : 's'})`
}

/**
 * The pull-request-ready gate on one line (#1417): the check the placement names. A report built before the placement (or by a caller that did not
 * resolve it) says what it always said, the local statuses.
 */
function gateSummary(report: Pick<StatusReport, 'localCiGate' | 'prReadyGate'>): string {
  if (report.prReadyGate) return prReadyGateSummary(report.prReadyGate)
  return report.localCiGate ? localCiGateSummary(report.localCiGate) : ''
}

/** How a repository's `.molten/project.json` stands against the declared scan, in a few words; `no-file` says nothing (it is not an issue). */
function moltenScanText(entry: StatusMoltenScan): string | undefined {
  switch (entry.state) {
    case 'same':
      return `${entry.file}: same`
    case 'differs':
      return `${entry.file} ci.security differs (sf security declare)`
    case 'absent':
      return `${entry.file} declares no ci.security (sf security declare adds it)`
    case 'unreadable':
      return `${entry.file} unreadable (${entry.message ?? 'unknown error'})`
    default:
      return undefined
  }
}

/**
 * The dependency scan the project declares (#1386), on one line: the check, where its report is, and whether `.molten/project.json` says the
 * same. A scan the harness installed but the manifest does not declare yet says so, and `none declared` says there is nothing.
 */
export function dependencyScanSummary(scan: StatusDependencyScan): string {
  return `${dependencyDeclarationSummary(scan)}${dependencyChoiceSummary(scan)}`
}

function dependencyDeclarationSummary(scan: StatusDependencyScan): string {
  const molten = scan.molten.map(moltenScanText).filter((text): text is string => text !== undefined)
  if (scan.declared) {
    const report = scan.declared.report
    const where = report ? `report ${report.artifact}/${report.file || 'report.json'}${report.format ? `, ${report.format}` : ''}` : 'no report declared, the advisories are read from the job log'
    return `${scan.declared.checks.join('; ')} (${[where, ...molten].join('; ')})`
  }
  if (scan.installed) return `installed, not declared (run sf update)${molten.length > 0 ? `; ${molten.join('; ')}` : ''}`
  return 'none declared'
}

/** The scans the project already has, as the checks a pull request shows. */
const foundChecks = (scan: StatusDependencyScan): string => [...new Set((scan.found ?? []).map((found) => found.check))].join('; ')

/**
 * Whose scan the project runs (#1387): the harness's, or its own (`project (kept: <checks>)`); and when the project already has a scan and
 * nobody said, what the agent does about it: ask the developer, then run the command the developer picks.
 */
function dependencyChoiceSummary(scan: StatusDependencyScan): string {
  if (scan.choice?.scan === 'harness') return '; scan choice: harness'
  if (scan.choice?.scan === 'project') return `; scan choice: project (kept: ${foundChecks(scan) || scan.declared?.checks.join('; ') || 'no scan found'})`
  if (scan.found && scan.found.length > 0) return `; scan choice: not asked: ${foundChecks(scan)} found, ask the developer, then sf security scan keep|replace`
  return ''
}

const STATUS_ICON: Record<PreconditionStatus, string> = { ok: '✓', warn: '⚠', fail: '✗', skip: '·' }

function colorize(status: PreconditionStatus, text: string): string {
  switch (status) {
    case 'ok':
      return chalk.green(text)
    case 'warn':
      return chalk.yellow(text)
    case 'fail':
      return chalk.red(text)
    case 'skip':
      return chalk.gray(text)
  }
}

export function renderHuman(payload: RenderPayload): string {
  const { report, preconditions } = payload
  const lines: string[] = []

  lines.push(chalk.bold('SaaSFoundryAI — Project Status'))
  lines.push('')
  if (report.manifest) {
    lines.push(`${chalk.gray('Project:')} ${report.manifest.projectName} (${report.manifest.structure}) — v${report.manifest.version}`)
    if (report.cli) lines.push(`${chalk.gray('CLI:')} ${cliSummary(report.cli)}`)
    if (report.capabilities) {
      lines.push(`${chalk.gray('Profile:')} ${report.capabilities.effectiveProfile}`)
      lines.push(`${chalk.gray('Capabilities:')} stack ${report.capabilities.technicalStack}, harness ${report.capabilities.collaborationHarness}`)
      lines.push(`${chalk.gray('Profile reason:')} ${report.capabilities.reason}`)
      if (report.capabilities.previewCommand) lines.push(`${chalk.gray('Preview full profile:')} ${report.capabilities.previewCommand}`)
    }
    lines.push(`${chalk.gray('Workflow:')} ${workflowSummary(report.manifest.workflow)}`)
    if (report.delegation) lines.push(`${chalk.gray('Delegation:')} ${delegationSummary(report.delegation)}`)
    if (report.routing) lines.push(`${chalk.gray('Routing:')} ${routingSummary(report.routing)}`)
  } else {
    lines.push(chalk.red('Not a SaaSFoundryAI project (no .saasfoundry.json)'))
    if (report.cli) lines.push(`${chalk.gray('CLI:')} ${cliSummary(report.cli)}`)
  }
  if (report.git.available) {
    const dirty = report.git.isClean === false ? chalk.yellow(' (dirty)') : ''
    const tracking = report.git.upstream ? chalk.gray(` → ${report.git.upstream} [ahead ${report.git.ahead ?? '?'}, behind ${report.git.behind ?? '?'}]`) : ''
    const unborn = report.git.unborn ? chalk.gray(' (no commits yet)') : ''
    lines.push(`${chalk.gray('Git:')} ${report.git.branch ?? 'detached'}${unborn}${dirty}${tracking}`)
  }
  if (report.localCi) lines.push(`${chalk.gray('local-ci:')} ${localCiSummary(report.localCi)}`)
  if (report.localCiGate) lines.push(`${chalk.gray('local-ci gate:')} ${gateSummary(report)}`)
  if (report.dependencyScan) lines.push(`${chalk.gray('dependency-scan:')} ${dependencyScanSummary(report.dependencyScan)}`)
  if (report.installedSkills.length > 0) {
    lines.push(`${chalk.gray('Skills:')} ${report.installedSkills.join(', ')}`)
  }
  if (report.manifest) {
    const languages = resolveOutputLanguages(report.manifest)
    // Stay quiet in the all-English case: restating the default on every run
    // trains people to skim past the block that matters when it is not.
    if (!isAllDefaultLanguages(languages)) {
      lines.push(`${chalk.gray('AI writes in:')} srs ${languages.srs}, tickets ${languages.tickets}, code comments ${languages.codeComments}`)
    }
  }
  // Only a project with a line besides its working branch has the section (#1442)
  if (report.lines) lines.push(...renderLinesHuman(report.lines))
  lines.push('')
  lines.push(chalk.bold('Preconditions'))
  for (const p of preconditions) {
    const icon = colorize(p.status, STATUS_ICON[p.status])
    const header = `${icon} ${p.description}`
    const details = p.details ? chalk.gray(` — ${p.details}`) : ''
    lines.push(`  ${header}${details}`)
    if (p.remediation && (p.status === 'fail' || p.status === 'warn')) {
      lines.push(`      ${chalk.gray('→')} ${p.remediation}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

/** `{ name, statuses }` of the workflow for `--json` (#1249); `name` is null when the manifest records no preset. */
function workflowPresetJson(workflow: WorkflowConfig | undefined): { name: string | null; statuses: string[] } | null {
  if (!workflow?.tool || workflow.tool === 'none') return null
  return { name: workflow.template ?? null, statuses: workflowStatusNames(workflow) }
}

export function renderJson(payload: RenderPayload): string {
  const { report, preconditions } = payload
  const out = {
    schemaVersion: 1,
    projectRoot: report.projectRoot,
    manifest: report.manifest
      ? {
          version: report.manifest.version,
          projectName: report.manifest.projectName,
          structure: report.manifest.structure,
          workflow: report.manifest.workflow?.tool ?? null,
          // Additive (#1249): the preset and its statuses in order, null without a workflow tool
          workflowPreset: workflowPresetJson(report.manifest.workflow),
          tools: report.manifest.tools ?? null,
          // Always resolved, never echoed raw: a consumer must not have to
          // re-implement the "absent means English" rule.
          language: resolveOutputLanguages(report.manifest)
        }
      : null,
    capabilities: report.capabilities ?? null,
    // Additive (#1026): the effective consent with its shared and local layers, null without a harness
    delegation: report.delegation ?? null,
    // Additive (#1035): the automatic routing of this clone, null without a harness. #933 adds the grid
    // version, the project overrides and the state of every tier agent to the same object.
    routing: report.routing ?? null,
    // Additive (#943): the local CI pipeline the project declares in .molten/project.json, null without that file
    localCi: report.localCi ?? null,
    // Additive (#1104): the commit statuses the local CI gate requires and where that list comes from, null unless the project has a workflow and its code is on GitHub
    localCiGate: report.localCiGate ?? null,
    // Additive (#1417): the pull-request-ready gate the placement gives (the local statuses or the required checks of the base branch on GitHub), null unless the project has a workflow and its code is on GitHub
    prReadyGate: report.prReadyGate ?? null,
    // Additive (#1386): the dependency scan the project declares in its manifest and in .molten/project.json, null without a manifest
    dependencyScan: report.dependencyScan ?? null,
    // Additive (#1103): the CLI that produced the report and, in the CLI's own repository, how its build stands.
    // Additive (#1401): `cli.release`, the npm channel of a published package (`latest` or `next`) and, with the network, the dist-tags the registry answered (`null` when it did not).
    cli: report.cli ?? null,
    // Additive (#1442): the report of `sf workflow line list --json` with the open pull requests of each line, null for a project with no line besides its working branch
    lines: report.lines ?? null,
    git: report.git,
    installedSkills: report.installedSkills,
    // Additive (#1107): the personal skills set against the project's, null without a manifest
    personalSkills: report.personalSkills ?? null,
    // Additive: the facts behind the three instruction preconditions (#939)
    instructions: report.instructions ?? null,
    preconditions: preconditions.map((p) => ({
      name: p.name,
      description: p.description,
      status: p.status,
      details: p.details ?? null,
      remediation: p.remediation ?? null
    }))
  }
  return JSON.stringify(out, null, 2)
}

/**
 * The CLI that produced the report (#1103): its version and where it comes from, so a session sees which CLI
 * answered. The rules for reading the report are not part of it; they live in the project instructions.
 * A release candidate says its npm channel (#1401): `next` is not the one `npm install` follows by default.
 */
export function cliSummary(cli: StatusCli): string {
  if (cli.channel.channel !== 'package') return describeCliVersion(cli.version, cli.channel)
  return releaseChannelOf(cli.version) === 'next' ? `${cli.version} (package, next channel)` : `${cli.version} (package)`
}

/**
 * The status report states facts. What an agent does with a `fail`, a `warn` or a `skip` is written once, in the
 * generated region of the project's `AGENTS.md` (`STATUS_OUTPUT_INSTRUCTIONS`), where it is read with the rest of
 * the rules: a hook that ends in "you MUST" repeats an order the instructions already give.
 */
export function renderAgentFriendly(payload: RenderPayload): string {
  const { report, preconditions } = payload
  const lines: string[] = []
  lines.push('# SaaSFoundryAI project status')
  lines.push('')
  if (report.manifest) {
    lines.push(`- project: ${report.manifest.projectName} (${report.manifest.structure}, v${report.manifest.version})`)
    if (report.cli) lines.push(`- cli: ${cliSummary(report.cli)}`)
    if (report.capabilities) {
      lines.push(`- effective profile: ${report.capabilities.effectiveProfile}`)
      lines.push(`- technical stack: ${report.capabilities.technicalStack}`)
      lines.push(`- collaboration harness: ${report.capabilities.collaborationHarness}`)
      lines.push(`- profile reason: ${report.capabilities.reason}`)
      if (report.capabilities.previewCommand) lines.push(`- full-profile preview: ${report.capabilities.previewCommand}`)
    }
    lines.push(`- workflow: ${workflowSummary(report.manifest.workflow)}`)
    if (report.delegation) lines.push(`- delegation: ${delegationSummary(report.delegation)}`)
    if (report.routing) lines.push(`- routing: ${routingSummary(report.routing)}`)
    const srs = report.manifest.tools?.srs
    lines.push(`- srs: ${srs?.enabled ? `${srs.backend} — ${srs.rootPage?.name ?? 'no root page'}` : 'not installed'}`)
  } else {
    lines.push('- project: NOT a SaaSFoundryAI project (no .saasfoundry.json)')
    if (report.cli) lines.push(`- cli: ${cliSummary(report.cli)}`)
  }
  if (report.git.available) {
    const state = [report.git.unborn ? 'no commits yet' : null, report.git.isClean === false ? 'dirty' : 'clean'].filter(Boolean).join(', ')
    lines.push(`- git: ${report.git.branch ?? 'detached'} (${state})`)
  }
  if (report.localCi) lines.push(`- local-ci: ${localCiSummary(report.localCi)}`)
  if (report.localCiGate) lines.push(`- local-ci-gate: ${gateSummary(report)}`)
  if (report.dependencyScan) lines.push(`- dependency-scan: ${dependencyScanSummary(report.dependencyScan)}`)
  if (report.installedSkills.length > 0) {
    lines.push(`- skills: ${report.installedSkills.join(', ')}`)
  }
  if (report.manifest) {
    const languages = resolveOutputLanguages(report.manifest)
    lines.push(`- output language: srs ${languages.srs}, tickets ${languages.tickets}, code comments ${languages.codeComments}`)
  }
  lines.push('')
  // Only a project with a line besides its working branch has the section (#1442)
  if (report.lines) lines.push(...renderLinesAgent(report.lines), '')
  lines.push('## Preconditions')
  for (const p of preconditions) {
    lines.push(`- [${p.status}] ${p.description}${p.details ? ` — ${p.details}` : ''}`)
    if (p.remediation && (p.status === 'fail' || p.status === 'warn')) {
      lines.push(`  - remediation: ${p.remediation}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

/** Compatible export for existing integrations and SessionStart hooks. */
export const renderClaudeFriendly = renderAgentFriendly
