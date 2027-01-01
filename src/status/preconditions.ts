import fs from 'fs'
import path from 'path'

import type { HarnessAgent } from '../harness/agent-registry'
import { CAPTURE_ERROR_WINDOW_DAYS } from '../harness/capture-errors'
import { hookCliText } from '../harness/hook-cli'
import { BOOTSTRAP_COMMAND } from '../installers/harness-provisioning'
import { migration007 } from '../migrations/manifest/007-jira-project-key'
import { srsTicketGateOf, srsTicketGateSummary } from '../srs/ticket-gate'
import { boardAdapterStanding, supportedBoardTools } from '../utils/board-adapter-contract'
import { boardRemediation, JIRA_PROJECT_KEY_STEP, missingBoardDetail, missingJiraSetup } from '../utils/workflow-board'
import { holdsJiraSite, legacyJiraUrl } from '../workflow/jira-url'
import { appPaths, type StatusReport } from './collect'
import { checkJiraCredentials } from './jira-credentials'
import { CODEX_INSTRUCTION_LIMIT, compareCliVersions, compareVersions, MIN_CLAUDE_CODE_VERSION } from './instruction-diagnostics'
import { checkPersonalSkills } from './personal-skills'
import { releaseAdvice, releaseChannelOf } from './release-channel'

export type PreconditionStatus = 'ok' | 'warn' | 'fail' | 'skip'

export interface Precondition {
  name: string
  description: string
  status: PreconditionStatus
  details?: string
  remediation?: string
}

function checkManifest(report: StatusReport): Precondition {
  if (!report.manifest) {
    return {
      name: 'manifest',
      description: 'Project is a SaaSFoundryAI project (.saasfoundry.json present)',
      status: 'fail',
      details: `No manifest at ${report.manifestPath}`,
      remediation: 'Run `sf new` to create a new project, or `cd` into an existing SaaSFoundryAI project.'
    }
  }
  return { name: 'manifest', description: 'Manifest present', status: 'ok', details: `version ${report.manifest.version}` }
}

const REFRESH_ADAPTER = 'Run `sf update` to refresh the adapter and the workflow skill; a copy you edited is kept as it is and the new one is written next to it as `<file>.saasfoundry.new`: merge it.'

const namesOf = (commands: string[]): string => commands.map((command) => `'${command}'`).join(', ')

function checkWorkflow(report: StatusReport): Precondition {
  const workflow = report.manifest?.workflow
  if (!report.manifest) {
    return { name: 'workflow', description: 'Workflow configured', status: 'skip', details: 'No manifest' }
  }
  if (!workflow || !workflow.tool || workflow.tool === 'none') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'warn',
      details: 'No workflow tool configured',
      remediation: 'Run `sf workflow use <template>` to configure a workflow.'
    }
  }
  // The workflow scripts refuse every ticket command of a tool whose adapter declares no contract (#1503): that is a
  // project that cannot move a ticket, not a board to attach, so it comes before the board
  const standing = boardAdapterStanding(report.projectRoot, workflow.tool)
  if (standing.state === 'unsupported') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'fail',
      details: `tool: ${workflow.tool}, whose adapter declares no contract (no \`capabilities\` command): the workflow scripts refuse every ticket command`,
      remediation: `Supported today: ${supportedBoardTools().join(', ')}. Select one with \`sf workflow create <name>\`, then \`sf workflow use <name>\`; a tool that is not listed needs an adapter that declares its capabilities first.`
    }
  }
  // The scripts let only the GitHub adapter through without a declaration; any other that predates the contract is refused whole
  if (standing.state === 'outdated') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'fail',
      details: `tool: ${workflow.tool}, whose installed adapter predates the adapter contract (no \`capabilities\` command): the workflow scripts refuse every ticket command, and only the github-projects adapter is let through without a declaration`,
      remediation: REFRESH_ADAPTER
    }
  }
  if (standing.state === 'invalid') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'fail',
      details: `tool: ${workflow.tool}, whose installed adapter declares a contract the workflow scripts cannot read (${standing.why}): they refuse every ticket command`,
      remediation: `${REFRESH_ADAPTER} The adapter and the workflow skill must come from one release.`
    }
  }
  // A command that every move of a ticket reads: `update-status` is refused for each target, so no ticket moves, which is no warning
  if (standing.state === 'incomplete' && standing.blocking.length > 0) {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'fail',
      details: `tool: ${workflow.tool}, whose installed adapter does not declare ${namesOf(standing.missing)}: ${namesOf(standing.blocking)} ${standing.blocking.length === 1 ? 'is' : 'are'} read by every move of a ticket, so no ticket can move`,
      remediation: `${REFRESH_ADAPTER} The adapter and the workflow skill must come from one release.`
    }
  }
  const missingBoard = missingBoardDetail(workflow)
  if (missingBoard) {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'warn',
      details: `tool: ${workflow.tool}, ${missingBoard}`,
      remediation: boardRemediation(workflow)
    }
  }
  if (standing.state === 'legacy') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'warn',
      details: `tool: ${workflow.tool}, whose installed adapter predates the adapter contract (no \`capabilities\` command): the workflow scripts keep working with it, as they do only for this adapter, and say so on every run`,
      remediation: REFRESH_ADAPTER
    }
  }
  if (standing.state === 'incomplete') {
    return {
      name: 'workflow',
      description: 'Workflow configured',
      status: 'warn',
      details: `tool: ${workflow.tool}, whose installed adapter does not declare ${namesOf(standing.missing)}: the commands whose guards read ${standing.missing.length === 1 ? 'it' : 'them'} are refused, naming ${standing.missing.length === 1 ? 'it' : 'them'}, and the others work`,
      remediation: REFRESH_ADAPTER
    }
  }
  // The text of an adapter that builds its declaration at run time does not say what it declares, and this check never runs it
  const unverified = standing.state === 'unverified' ? ', whose adapter declares a contract that is only known once it runs (this check reads text and never runs it)' : ''
  return { name: 'workflow', description: 'Workflow configured', status: 'ok', details: `tool: ${workflow.tool}${unverified}` }
}

/**
 * A Jira manifest written before #1577 may still hold the URL of the site. A check of its own: the `fail` of an unsupported adapter would hide a warning
 * placed in `checkWorkflow`. The instructions generated then hold it too, in the workflow section. It says where a site is and never which one.
 */
function checkJiraSite(report: StatusReport): Precondition | undefined {
  const workflow = report.manifest?.workflow
  if (workflow?.tool !== 'jira') return undefined
  const check = { name: 'jira-site', description: 'No Jira URL in the manifests or in the workflow section of the instructions' }
  const inManifest = holdsJiraSite(workflow)
  const migrates = (report.manifest?.manifestVersion ?? 0) < migration007.to && legacyJiraUrl(report.manifest).action === 'remove'
  const lines = (report.jiraSiteLines ?? []).map(({ file, line }) => `\`${file}\` (line ${line})`)
  const apps = (report.jiraSiteManifests ?? []).map((file) => `\`${file}\``)
  if (!inManifest && lines.length === 0 && apps.length === 0) return { ...check, status: 'ok' }
  const found = [
    ...(inManifest ? ['`workflow.projectUrl` of `.saasfoundry.json`'] : []),
    ...apps.map((app) => `\`workflow.projectUrl\` of ${app}`),
    ...lines.map((line) => `the workflow section of ${line}`)
  ]
  return {
    ...check,
    status: 'warn',
    details: `the URL of a Jira project is still in ${found.join(' and in ')}, and the site belongs outside the repository, with the token`,
    remediation: [
      // The URL is what named the project, so a manifest without a key needs one in its place. `sf update` does both when it can read the key
      ...(inManifest && migrates ? ['Run `sf update`: it writes the project key and removes the URL.'] : []),
      ...(inManifest && !migrates ? ['Remove `workflow.projectUrl` from `.saasfoundry.json`.', ...(missingJiraSetup(workflow).projectKey ? [JIRA_PROJECT_KEY_STEP] : [])] : []),
      ...(apps.length > 0 ? [`Remove \`workflow.projectUrl\` from ${apps.join(' and ')}.`] : []),
      ...(lines.length > 0 ? [`Remove the \`Project URL\` line from ${lines.join(' and ')}.`] : [])
    ].join(' ')
  }
}

function checkSrs(report: StatusReport): Precondition {
  const srs = report.manifest?.tools?.srs
  if (!report.manifest) {
    return { name: 'srs', description: 'SRS module installed', status: 'skip', details: 'No manifest' }
  }
  if (!srs || !srs.enabled) {
    return {
      name: 'srs',
      description: 'SRS module installed',
      status: 'skip',
      details: 'SRS module not installed',
      remediation: 'Run `sf update --add-modules srs` to install the SRS module.'
    }
  }
  if (!srs.rootPage?.id) {
    return {
      name: 'srs',
      description: 'SRS module installed',
      status: 'warn',
      details: `Backend ${srs.backend} enabled but rootPage missing; ${srsTicketGateSummary(srsTicketGateOf(report.manifest))}`,
      remediation: 'Run `sf update --add-modules srs` to finalize SRS setup.'
    }
  }
  // The board CLI refuses a ticket without an SRS page on this project unless its kind is exempt (#1380): say which
  return { name: 'srs', description: 'SRS module installed', status: 'ok', details: `${srs.backend} → ${srs.rootPage.name}; ${srsTicketGateSummary(srsTicketGateOf(report.manifest))}` }
}

function checkGit(report: StatusReport): Precondition {
  if (!report.git.available) {
    return {
      name: 'git',
      description: 'Git repository initialized',
      status: 'warn',
      details: 'Not a git repository',
      remediation: 'Run `git init` to initialize a repository.'
    }
  }
  if (report.git.unborn) {
    return {
      name: 'git',
      description: 'Git branch has a first commit',
      status: 'warn',
      details: `Branch ${report.git.branch} has no commits yet`,
      remediation:
        report.manifest?.workflow?.tool && report.manifest.workflow.tool !== 'none'
          ? `Create the first ticket, then run \`${BOOTSTRAP_COMMAND}\`: it makes the first commit on the main branch, creates the working branch and closes the ticket.`
          : 'Make the first commit before running workflow transitions: the working branch is created from it.'
    }
  }
  if (report.git.isClean === false) {
    return {
      name: 'git',
      description: 'Git working tree clean',
      status: 'warn',
      details: `Branch ${report.git.branch ?? 'unknown'} has uncommitted changes`,
      remediation: 'Commit or stash changes before running workflow transitions.'
    }
  }
  return { name: 'git', description: 'Git working tree clean', status: 'ok', details: `Branch ${report.git.branch ?? 'unknown'}` }
}

function checkGh(report: StatusReport): Precondition {
  const gh = report.tools.find((t) => t.name === 'gh')
  if (!gh) {
    return { name: 'gh', description: 'GitHub CLI available', status: 'skip', details: 'Not checked (use --check-gh)' }
  }
  if (!gh.available) {
    return {
      name: 'gh',
      description: 'GitHub CLI available',
      status: 'warn',
      details: '`gh` not found in PATH',
      remediation: 'Install GitHub CLI: https://cli.github.com/'
    }
  }
  return { name: 'gh', description: 'GitHub CLI available', status: 'ok', details: gh.version }
}

/**
 * Runtime preconditions — whether the project can actually start (#587).
 *
 * `sf status` knew the manifest, the workflow, the SRS and the git tree, and none of those
 * is the reason a generated project fails to start. A user hit a taken port and read four
 * `ok`s, then 219 TypeScript errors that never mentioned a port:
 *
 *   port taken → initAndStartDb stopped → db:setup:dev never ran → no prisma client
 *              → `@/generated/prisma/client` missing → 219 errors
 *
 * These three say that in one line each.
 *
 * **A remediation is a command, not a paragraph.** Every one below runs as printed, with no
 * placeholder for a human to resolve and no path for an agent to guess — which is the half
 * of #582 that was missing.
 */

/** Not a generated project, so nothing to run: `skip`, never `fail`. */
function notApplicable(name: string, description: string): Precondition {
  return { name, description, status: 'skip', details: 'Not a generated project' }
}

function checkDependencies(report: StatusReport): Precondition {
  const description = 'Dependencies installed'
  const apps = appPaths(report.manifest)
  if (!apps) return notApplicable('dependencies', description)

  // Monorepo hoists to the root; multirepo installs per app. Checking the wrong one reports
  // a clean ok on a project that cannot build.
  const required = report.manifest?.structure === 'monorepo' ? ['.'] : [apps.api, apps.web]
  const missing = required.filter((rel) => !fs.existsSync(path.join(report.projectRoot, rel, 'node_modules')))

  if (missing.length === 0) {
    return { name: 'dependencies', description, status: 'ok', details: report.manifest?.structure === 'monorepo' ? 'root node_modules present' : 'api and web installed' }
  }

  return {
    name: 'dependencies',
    description,
    status: 'fail',
    details: `node_modules missing in ${missing.join(', ')}`,
    // `sf resume` finishes all of it in one command and knows the topology (#588); the
    // literal is kept beside it so the line stays actionable without the CLI on PATH.
    remediation: `sf resume   (or: ${report.manifest?.structure === 'monorepo' ? 'npm install' : missing.map((rel) => `npm install --prefix ${rel}`).join(' && ')})`
  }
}

function checkDatabase(report: StatusReport): Precondition {
  const description = 'Database reachable'
  const apps = appPaths(report.manifest)
  if (!apps) return notApplicable('database', description)

  if (report.manifest?.modules?.dbSetup !== 'docker') {
    return { name: 'database', description, status: 'skip', details: `Not hosted by this project (dbSetup: ${report.manifest?.modules?.dbSetup ?? 'unknown'})` }
  }

  // Unreached is not unreachable. Under --no-network the honest answer is that nobody asked,
  // which is the distinction recap.sh already draws for the SRS and the board.
  if (!report.database) {
    return { name: 'database', description, status: 'skip', details: 'Not checked (run `sf status` without --no-network)' }
  }

  if (report.database.reachable) {
    return { name: 'database', description, status: 'ok', details: `answering on ${report.database.port}` }
  }

  return {
    name: 'database',
    description,
    status: 'fail',
    details: `nothing answering on ${report.database.port}`,
    remediation: `sf resume   (or: docker compose -f ${path.join(apps.api, 'docker-compose.dev-services.yml')} up -d db-dev)`
  }
}

function checkOrmClient(report: StatusReport): Precondition {
  const description = 'ORM client generated'
  const apps = appPaths(report.manifest)
  if (!apps) return notApplicable('ormClient', description)

  const generated = path.join(report.projectRoot, apps.api, 'src', 'generated', 'prisma')
  if (fs.existsSync(generated)) {
    return { name: 'ormClient', description, status: 'ok', details: `${path.join(apps.api, 'src/generated/prisma')} present` }
  }

  // The one that surfaced as 219 errors about a missing module.
  return {
    name: 'ormClient',
    description,
    status: 'fail',
    details: `${path.join(apps.api, 'src/generated/prisma')} missing — imports of @/generated/prisma will not resolve`,
    remediation: `sf resume   (or: npm run db:setup:dev --prefix ${apps.api})`
  }
}

/**
 * Which repository a bare `gh` call targets. Without a recorded default, gh prefers a
 * remote named `upstream`, then `github`, then `origin` — so adding the conventional
 * `upstream` of a fork silently retargets every ticket and PR command (#840). The
 * workflow scripts pass GH_REPO from `origin`; this tells the developer about the rest.
 */
function checkGhRepository(report: StatusReport): Precondition | undefined {
  const remotes = report.git.remotes ?? {}
  const origin = remotes.origin
  if (!report.git.available || !origin) return undefined
  const ghRemote = report.git.ghDefaultRemote ?? ['upstream', 'github', 'origin'].find((name) => remotes[name])
  const ghRepo = ghRemote ? remotes[ghRemote] : undefined
  const description = 'GitHub CLI targets origin'
  if (!ghRepo || ghRepo === origin) return { name: 'ghRepository', description, status: 'ok', details: origin }
  return {
    name: 'ghRepository',
    description,
    status: 'warn',
    details: `gh resolves the ${ghRemote} remote (${ghRepo}), not origin (${origin}). The workflow scripts target origin; a bare gh call does not.`,
    remediation: `gh repo set-default ${origin}`
  }
}

/**
 * Instruction preconditions — whether the declared coding agents read AGENTS.md whole (#939).
 * Each is `warn`: the agent still runs, without some or all of the project's rules.
 */
function agentNotDeclared(name: string, description: string, report: StatusReport, agent: HarnessAgent): Precondition | undefined {
  const agents = report.instructions?.agents
  if (!agents) return { name, description, status: 'skip', details: 'No instruction file or agent declaration to diagnose' }
  if (!agents.includes(agent)) return { name, description, status: 'skip', details: `${agent} is not declared (sf agents list)` }
  return undefined
}

function checkInstructionShadowing(report: StatusReport): Precondition {
  const name = 'instructionShadowing'
  const description = 'No CLAUDE.md hides AGENTS.md from Claude Code'
  const skipped = agentNotDeclared(name, description, report, 'claude-code')
  if (skipped) return skipped
  const files = report.instructions?.shadowing ?? []
  if (files.length === 0) return { name, description, status: 'ok' }
  const outside = files.filter((file) => path.relative(report.projectRoot, file).startsWith('..'))
  return {
    name,
    description,
    status: 'warn',
    details: `Claude Code reads these instead of AGENTS.md: ${files.join(', ')}`,
    remediation:
      'Move what each file says into AGENTS.md, then delete it — `sf update` does this for project files left by an older harness. ' +
      (outside.length
        ? `Files above the project (${outside.join(', ')}) apply to every checkout below them: move or delete them yourself.`
        : 'Keep personal notes out of CLAUDE.local.md for the same reason.')
  }
}

function checkClaudeCodeVersion(report: StatusReport): Precondition {
  const name = 'claudeCodeVersion'
  const description = `Claude Code ${MIN_CLAUDE_CODE_VERSION} or newer reads AGENTS.md`
  const skipped = agentNotDeclared(name, description, report, 'claude-code')
  if (skipped) return skipped
  const claude = report.instructions?.claudeCode
  if (!claude?.version) return { name, description, status: 'skip', details: claude?.reason ?? 'Not checked' }
  if (compareVersions(claude.version, MIN_CLAUDE_CODE_VERSION) >= 0) return { name, description, status: 'ok', details: claude.version }
  return {
    name,
    description,
    status: 'warn',
    details: `Claude Code ${claude.version} on PATH does not read AGENTS.md`,
    remediation: `Run \`claude update\` (or reinstall Claude Code) to reach ${MIN_CLAUDE_CODE_VERSION} or newer.`
  }
}

function checkCodexInstructionSize(report: StatusReport): Precondition {
  const name = 'codexInstructionSize'
  // The limit `.codex/config.toml` sets, once `sf update` or `sf agents refresh` raised it (#1154), or Codex's default.
  const configured = report.instructions?.codexLimit
  const limit = configured ?? CODEX_INSTRUCTION_LIMIT
  const description = configured === undefined ? `AGENTS.md fits Codex's ${limit / 1024} KiB limit` : `AGENTS.md fits Codex's project_doc_max_bytes (${limit} bytes, .codex/config.toml)`
  const skipped = agentNotDeclared(name, description, report, 'codex')
  if (skipped) return skipped
  const sizes = report.instructions?.codexSizes ?? []
  const over = sizes.filter((size) => size.bytes > limit)
  if (over.length === 0) {
    const measured = sizes.map((size) => `${size.directory}: ${size.bytes} bytes`).join(', ') || 'No AGENTS.md'
    // Codex reads a project's `.codex/config.toml` only once it trusts the project.
    return { name, description, status: 'ok', details: configured === undefined ? measured : `${measured} (applies once Codex trusts the project)` }
  }
  return {
    name,
    description,
    status: 'warn',
    details: `Codex cuts what it loads past ${limit} bytes: ${over.map((size) => `${size.directory} loads ${size.bytes} bytes (${size.files.join(' + ')})`).join('; ')}`,
    remediation: 'Run `sf agents refresh` (or `sf update`) to raise `project_doc_max_bytes` in `.codex/config.toml`, or move detail out of AGENTS.md and its imports into docs or skills it names.'
  }
}

/** A reference that names a CLAUDE.md the project does not hold: the file the v3 → v4 migration deleted (#1152). Listed up to this many. */
const STALE_REFERENCES_SHOWN = 5

function checkInstructionReferences(report: StatusReport): Precondition {
  const name = 'instructionReferences'
  const description = 'AGENTS.md names no CLAUDE.md that is missing'
  const stale = report.instructions?.staleReferences
  if (!stale) return { name, description, status: 'skip', details: 'No instruction file or agent declaration to diagnose' }
  if (stale.length === 0) return { name, description, status: 'ok' }
  const shown = stale.slice(0, STALE_REFERENCES_SHOWN).map((reference) => `${reference.file}:${reference.line} names ${reference.reference}`)
  const more = stale.length > shown.length ? `, and ${stale.length - shown.length} more` : ''
  return {
    name,
    description,
    status: 'warn',
    details: `${shown.join('; ')}${more}: ${stale.length === 1 ? 'that file does not' : 'those files do not'} exist`,
    remediation:
      'Point each mention at the AGENTS.md that replaced the file, or delete it. `sf update` does this for the sections it moves out of a CLAUDE.md; a project already migrated by an earlier release is edited by hand.'
  }
}

/**
 * Tier agents — whether the delegation agents on disk are the ones the routing renders (#933). Each
 * problem is a `warn`: a delegation still starts, on a model or an effort the routing no longer says.
 * `missing` and `outdated` (nobody edited the file, the grid or the overrides moved on) are fixed by a
 * refresh; an `edited` file is kept by the refresh, so the edit has to be undone or moved first.
 */
function checkTierAgents(report: StatusReport): Precondition {
  const name = 'tierAgents'
  const description = 'Tier agents match the routing grid'
  const routing = report.routing
  if (!routing) return { name, description, status: 'skip', details: 'No managed harness' }
  if ('error' in routing) return { name, description, status: 'skip', details: 'The routing could not be read' }
  if (routing.tierAgentsIssue) {
    return {
      name,
      description,
      status: 'warn',
      details: `Tier agents could not be compared with routing grid v${routing.gridVersion}: ${routing.tierAgentsIssue}`,
      remediation: 'Fix modules.harness.routing in .saasfoundry.json (or the private agent inventory in the Git directory), then run `sf agents refresh --scope shared`.'
    }
  }
  if (routing.tierAgents.length === 0) return { name, description, status: 'skip', details: 'No declared coding agent has a tier agent (sf agents list)' }
  const off = routing.tierAgents.filter((agent) => agent.state !== 'ok')
  if (off.length === 0) return { name, description, status: 'ok', details: `${routing.tierAgents.length} match routing grid v${routing.gridVersion}` }
  const edited = off.filter((agent) => agent.state === 'edited').map((agent) => agent.path)
  const remediation = [
    ...(off.length > edited.length ? ['Run `sf agents refresh --scope shared` to regenerate the missing and outdated ones.'] : []),
    ...(edited.length
      ? [
          `Restore ${edited.join(', ')}, or move the change to modules.harness.routing in .saasfoundry.json, then run \`sf agents refresh --scope shared\`. A refresh never overwrites an edited tier agent: it writes a .saasfoundry.new sidecar, so delete the file to have it regenerated.`
        ]
      : [])
  ]
  return { name, description, status: 'warn', details: off.map((agent) => `${agent.path} ${agent.state}`).join('; '), remediation: remediation.join(' ') }
}

/**
 * Guard hook — whether the PreToolUse hook that refuses an agent's own bypass of a guard is in place (#1106). The
 * hook fails open by design, so its absence must not be silent: a project whose hook is missing, or declared but with
 * no CLI that can run it, lets an agent set an escape hatch or label its own ticket. The last is a `fail` (#1228), the
 * others a `warn`: the guards of the workflow scripts still refuse. Codex runs a project
 * hook only once it is trusted, which nothing here can see: `declared` is an `ok`, said as such on the `routing:` line.
 */
function checkGuardHook(report: StatusReport): Precondition {
  const name = 'guardHook'
  const description = 'Guard hook stops an agent from bypassing a guard'
  const routing = report.routing
  if (!routing) return { name, description, status: 'skip', details: 'No managed harness' }
  if ('error' in routing) return { name, description, status: 'skip', details: 'The routing could not be read' }
  const guard = routing.guard
  if (!guard?.length) return { name, description, status: 'skip', details: 'The guard hook was not read' }
  // The CLI the hook reaches cannot run it (#1228): the guard is open while it looks declared, which is what a `fail`
  // is for. A CLI that runs it but is older than the project runs an older guard: a `warn`, on purpose, so that a patch
  // release does not put every project on an older global CLI into `fail`. A missing or outdated hook is a `warn` too.
  const broken = guard.filter((entry) => entry.state === 'declared-not-runnable')
  const older = guard.filter((entry) => entry.state === 'declared-outdated-cli')
  const off = guard.filter((entry) => entry.state === 'missing' || entry.state === 'outdated')
  if (broken.length === 0 && older.length === 0 && off.length === 0) {
    // The shell shape mode is said when it is not the default: a team that switched it to warn or off sees it here (#1251).
    const shape = routing.shellShape && routing.shellShape !== 'refuse' ? [`shell shape ${routing.shellShape}`] : []
    return { name, description, status: 'ok', details: [...guard.map((entry) => `${entry.agent} ${entry.state}`), ...shape].join('; ') }
  }
  const details = [
    ...broken.map((entry) => `${entry.agent} guard hook reaches ${hookCliText(entry)}, which cannot run \`sf agents guard\``),
    ...older.map((entry) => `${entry.agent} guard hook reaches ${hookCliText(entry)}, older than ${report.manifest?.version ?? 'the project'}, the version that last updated this project`),
    ...off.map((entry) => `${entry.agent} guard hook ${entry.state}`)
  ]
  const upgrade = `Upgrade the CLI the hook reaches: \`npm install -D saasfoundryai-cli@${report.manifest?.version ?? 'latest'}\` in the project (the hook runs node_modules/.bin/saasfoundryai first), or \`npm install -g saasfoundryai-cli@latest\` for the saasfoundryai on the PATH.`
  const remediation = [
    ...(broken.length || older.length ? [upgrade] : []),
    ...(broken.length ? ['Until then every call passes unchecked: an agent is told to ask the developer for an escape hatch, but nothing refuses it when it sets one.'] : []),
    ...(off.length ? ['Run `sf agents refresh --scope shared` to write the current PreToolUse guard hook.'] : [])
  ]
  return { name, description, status: broken.length ? 'fail' : 'warn', details: details.join('; '), remediation: remediation.join(' ') }
}

/**
 * Capture hook — whether the CLI the capture hooks reach can record a delegation (#1228). The hook is in place, but an
 * older CLI with no `agents outcome capture`, or one older than the project, records nothing or less: the routing
 * learns from fewer outcomes. A `warn`, like the capture errors: a delegation still runs.
 */
function captureCliProblems(report: StatusReport): { details: string[]; remediation?: string } {
  const routing = report.routing
  if (!routing || 'error' in routing) return { details: [] }
  const broken = routing.capture.filter((entry) => entry.state === 'declared-not-runnable' || entry.state === 'declared-outdated-cli')
  if (broken.length === 0) return { details: [] }
  return {
    details: broken.map((entry) =>
      entry.state === 'declared-not-runnable'
        ? `${entry.agent} capture hook reaches ${hookCliText(entry)}, which cannot run \`sf agents outcome capture\`: delegations are not recorded`
        : `${entry.agent} capture hook reaches ${hookCliText(entry)}, older than ${report.manifest?.version ?? 'the project'}, the version that last updated this project`
    ),
    remediation: `Upgrade the CLI the capture hook reaches: \`npm install -D saasfoundryai-cli@${report.manifest?.version ?? 'latest'}\` in the project, or \`npm install -g saasfoundryai-cli@latest\` for the saasfoundryai on the PATH.`
  }
}

/**
 * Capture errors — whether the hooks that record every delegation have failed lately (#1105). The host discards a
 * hook's output and the hook always exits 0, so a payload that could not be read, a ledger that could not be written
 * or a routing adjustment that was skipped left no trace, and the routing learned from fewer outcomes. The capture now
 * logs each failure in the Git directory of the clone; this counts the last 7 days, so an old failure does not warn
 * for ever. A `warn`, not a `fail`: a delegation still runs, it is the measure that is lost.
 */
function checkCaptureErrors(report: StatusReport): Precondition {
  const name = 'captureErrors'
  const description = 'Delegation capture records every run'
  const routing = report.routing
  if (!routing) return { name, description, status: 'skip', details: 'No managed harness' }
  if ('error' in routing) return { name, description, status: 'skip', details: 'The routing could not be read' }
  const cli = captureCliProblems(report)
  const errors = routing.captureErrors
  if (!errors && cli.details.length === 0) return { name, description, status: 'skip', details: 'The capture error log was not read' }
  if ((errors?.count ?? 0) === 0 && cli.details.length === 0) return { name, description, status: 'ok', details: `No capture error in the last ${CAPTURE_ERROR_WINDOW_DAYS} days` }
  const details: string[] = [...cli.details]
  const remediation: string[] = cli.remediation ? [cli.remediation] : []
  if (errors && errors.count > 0) {
    const last = errors.last ? `; last ${errors.last.at} (${errors.last.stage}): ${errors.last.message}` : ''
    details.push(`${errors.count} capture error${errors.count === 1 ? '' : 's'} in the last ${CAPTURE_ERROR_WINDOW_DAYS} days${last}`)
    remediation.push(
      'The hooks that record delegations failed, so those delegations are missing from the ledger the routing learns from. The errors are in capture-errors.jsonl, in the Git directory of the clone (the saasfoundry folder next to delegations.jsonl). Fix the cause the last error names, then run `sf agents routing report` to see what was recorded; `sf agents refresh --scope shared` replaces an outdated hook.'
    )
  }
  return { name, description, status: 'warn', details: details.join('; '), remediation: remediation.join(' ') }
}

/**
 * Whether the CLI that produced the report is at least as new as what last wrote the project (#1103). A
 * project records the CLI version that last updated it (`version`) and the harness version it installed
 * (`modules.harness.version`); a CLI older than either reads a layout it predates, and its report can lack
 * lines the project's instructions rely on (`delegation:`, `routing:`). Left out when the caller did not say
 * which CLI runs. Nothing here runs a process.
 */
function checkCliVersion(report: StatusReport): Precondition | undefined {
  const cli = report.cli
  if (!cli) return undefined
  const name = 'cliVersion'
  const description = "SaaSFoundryAI CLI is not older than the project's harness"
  if (!report.manifest) return { name, description, status: 'skip', details: 'No manifest' }

  const where = cli.channel.channel === 'package' ? 'package' : `development checkout: ${cli.channel.path}${cli.channel.commit ? ` @ ${cli.channel.commit}` : ''}`
  const problems: string[] = []
  const comparison = compareCliVersions(cli.version, report.manifest.version)
  if (comparison !== undefined && comparison < 0) problems.push(`CLI ${cli.version} is older than ${report.manifest.version}, the version that last updated this project`)
  const projectHarness = report.manifest.modules?.harness?.version
  if (cli.harnessCurrentVersion !== undefined && projectHarness !== undefined && projectHarness > cli.harnessCurrentVersion) {
    problems.push(`the project's harness is v${projectHarness} and this CLI installs v${cli.harnessCurrentVersion}`)
  }

  if (problems.length === 0) {
    const noted = comparison === undefined ? `; ${cli.version} and ${report.manifest.version} could not be compared` : ''
    return { name, description, status: 'ok', details: `CLI ${cli.version}; project last updated by ${report.manifest.version}${noted}` }
  }
  // A project that a release candidate last updated follows the `next` channel: `latest` is older than it (#1401)
  const npmChannel = releaseChannelOf(report.manifest.version) === 'next' ? 'next' : 'latest'
  return {
    name,
    description,
    status: 'warn',
    details: `${problems.join('; ')} (running ${cli.version}, ${where})`,
    remediation:
      cli.channel.channel === 'package'
        ? `Run \`npm install -D saasfoundryai-cli@${report.manifest.version}\` in the project (or \`npm install -g saasfoundryai-cli@${npmChannel}\`): the project's own node_modules/.bin/saasfoundryai is the first CLI the session-start hook runs.`
        : `Update the checkout at ${cli.channel.path} (git pull) and run \`npm run build\` there.`
  }
}

/**
 * Whether the CLI is on the newest release of the npm channel it follows (#1401): a release candidate `X.Y.Z-N` follows `next`, a public
 * `X.Y.Z` follows `latest`. It reads the dist-tags `collectStatus` fetched, so it exists only when the network was used (`--no-network`
 * leaves it out, and the session-start report gains no line) and only for a published package. A registry that did not answer is a `skip`,
 * never a `fail`. On `next`, a public release at or above the candidate, or a newer candidate, is a `warn` whose remediation is the
 * developer's decision to take; on `latest`, a newer public release is reported as `ok` with its details.
 */
function checkCliRelease(report: StatusReport): Precondition | undefined {
  const cli = report.cli
  const release = cli?.release
  if (!cli || !release || release.distTags === undefined) return undefined
  const name = 'cliRelease'
  const description = 'CLI is on the newest release of its npm channel'
  if (release.distTags === null) return { name, description, status: 'skip', details: 'npm registry not reached' }

  const tags = release.distTags
  const seen = `npm: latest ${tags.latest ?? 'none'}, next ${tags.next ?? 'none'}`
  const advice = releaseAdvice(cli.version, release.channel, tags)
  switch (advice.kind) {
    case 'public-release':
      return {
        name,
        description,
        status: 'warn',
        details: `the public release ${advice.latest} is out, and this CLI ${cli.version} follows the next channel (${seen})`,
        remediation:
          "Leave the next channel with `npm install -D saasfoundryai-cli@latest` in the project (or `npm install -g saasfoundryai-cli@latest`), then run `sf update`. Installing the CLI is the developer's decision: ask before running it. The next dist-tag stays on the last candidate."
      }
    case 'newer-candidate':
      return {
        name,
        description,
        status: 'warn',
        details: `a newer release candidate ${advice.next} is out, and this CLI is ${cli.version} (${seen})`,
        remediation:
          "Move to it with `npm install -D saasfoundryai-cli@next` in the project (or `npm install -g saasfoundryai-cli@next`), then run `sf update`. Installing the CLI is the developer's decision: ask before running it."
      }
    case 'newer-public':
      return {
        name,
        description,
        status: 'ok',
        details: `a newer public release ${advice.latest} is available: \`npm install -D saasfoundryai-cli@latest\`, then \`sf update\` (CLI ${cli.version}; ${seen})`
      }
    case 'current':
      return { name, description, status: 'ok', details: `CLI ${cli.version} is the newest of the ${release.channel} channel (${seen})` }
  }
}

/**
 * Whether `dist/` is as new as `src/` in the CLI's own repository (#1103). `bin/sf.js` runs `dist/index.js`, which
 * nothing rebuilds after a pull, so the CLI the session-start hook resolves there can predate the sources it sits
 * next to. Left out anywhere else. Compares modification times that `collectStatus` read: nothing here touches the disk.
 */
function checkCliBuild(report: StatusReport): Precondition | undefined {
  const cli = report.cli
  if (!cli?.sourceRepository || !cli.build) return undefined
  const name = 'cliBuild'
  const description = 'CLI build is newer than its sources'
  const { distMtimeMs, newestSourceMtimeMs, newestSource } = cli.build
  const remediation = 'Run `npm run build`.'
  if (distMtimeMs === undefined) {
    return { name, description, status: 'warn', details: 'dist/index.js is missing: bin/sf.js cannot run, and the session-start hook falls back to the saasfoundryai on the PATH', remediation }
  }
  if (newestSourceMtimeMs !== undefined && newestSourceMtimeMs > distMtimeMs) {
    return {
      name,
      description,
      status: 'warn',
      details: `${newestSource ?? 'a file under src/'} changed ${new Date(newestSourceMtimeMs).toISOString()}, after dist/index.js was built ${new Date(distMtimeMs).toISOString()}: bin/sf.js runs the older build`,
      remediation
    }
  }
  return { name, description, status: 'ok', details: `dist/index.js built ${new Date(distMtimeMs).toISOString()}` }
}

/**
 * One dependency scan per project (#1387): a project that already runs a scan and never said whether to keep it has no second scan from the
 * harness, and the scan the harness would add is waiting for the developer. A `warn`, only in that case, so a project that decided (or has no scan
 * of its own) shows no line. It reads local files only, so it holds with `--no-network`.
 */
function checkDependencyScanChoice(report: StatusReport): Precondition | undefined {
  const scan = report.dependencyScan
  if (!report.manifest || !scan || scan.choice || !scan.found || scan.found.length === 0) return undefined
  const checks = [...new Set(scan.found.map((found) => found.check))].join('; ')
  return {
    name: 'dependencyScan',
    description: 'One dependency scan per project',
    status: 'warn',
    details: `${checks} found and no choice recorded: the harness installs no second scan beside it`,
    remediation: "Ask the developer whether to keep the project's scan or replace it with the harness's, then run `sf security scan keep` or `sf security scan replace`."
  }
}

export function evaluatePreconditions(report: StatusReport): Precondition[] {
  const dependencyScanChoice = checkDependencyScanChoice(report)
  const ghRepository = checkGhRepository(report)
  const cliVersion = checkCliVersion(report)
  const cliRelease = checkCliRelease(report)
  const cliBuild = checkCliBuild(report)
  const personalSkills = checkPersonalSkills(report)
  const jiraSite = checkJiraSite(report)
  const jiraCredentials = checkJiraCredentials(report)
  return [
    checkManifest(report),
    checkWorkflow(report),
    ...(jiraSite ? [jiraSite] : []),
    ...(jiraCredentials ? [jiraCredentials] : []),
    checkSrs(report),
    checkGit(report),
    ...(ghRepository ? [ghRepository] : []),
    checkGh(report),
    ...(cliVersion ? [cliVersion] : []),
    ...(cliRelease ? [cliRelease] : []),
    ...(cliBuild ? [cliBuild] : []),
    checkInstructionShadowing(report),
    checkClaudeCodeVersion(report),
    checkCodexInstructionSize(report),
    checkInstructionReferences(report),
    checkTierAgents(report),
    ...(personalSkills ? [personalSkills] : []),
    checkGuardHook(report),
    checkCaptureErrors(report),
    ...(dependencyScanChoice ? [dependencyScanChoice] : []),
    checkDependencies(report),
    checkDatabase(report),
    checkOrmClient(report)
  ]
}
