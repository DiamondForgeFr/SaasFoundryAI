import chalk from 'chalk'
import { lstat, readFile } from 'fs/promises'
import { join } from 'path'

import { isReferenceOnlyAdoption } from './agent-instructions'
import { CLAUDE_CAPTURE_HOOKS, isLegacyCaptureCommand } from './delegation-hooks'
import { CLAUDE_GUARD_HOOKS, isLegacyGuardCommand } from './guard-hook'
import { isLegacySessionStartCommand, SESSION_START_HOOKS } from './session-start-hook'
import type { ModuleMigrationPreview } from '../migrations/module/types'
import type { SaaSFoundryManifest } from '../types'
import {
  ClaudeHooksConfig,
  ClaudeSettingsShapeError,
  mergeClaudeSettingsHooks,
  mergeClaudeSettingsPermissions,
  mergeHooksInto,
  mergePermissionsInto,
  writeSettingsText
} from '../utils/claude-settings'

/**
 * What the harness keeps in a project's `.claude/settings.json`: the hooks and the permission rules.
 * One source for every path that writes them — the first install, `sf agents refresh`, `sf update`
 * (every run, and the harness v4 → v5 migration) and the scaffold `settings.json` templates — so a
 * rule added here reaches new and installed projects alike (#935).
 */
export const HARNESS_HOOKS: ClaudeHooksConfig = {
  // The project status at the start of a session, from the CLI the project resolves and not a bare `sf` (#1103).
  ...SESSION_START_HOOKS,
  // Every routed delegation appends its outcome to the clone ledger the routing adjusts itself from (#1035).
  ...CLAUDE_CAPTURE_HOOKS,
  // A Bash call that sets an escape hatch, labels a ticket's nature, or (for a delegated agent) merges is refused before it runs (#1106).
  ...CLAUDE_GUARD_HOOKS
}

const WORKFLOW_CLI = '.claude/skills/sf-workflow/workflow-cli.sh'
const BOARD_CLI = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
/** The code-host script the pull request commands moved to (#1513). Only its `help` is allowed: every command of it changes a pull request or reads one through the gate, so each asks. */
const PR_CLI = '.claude/skills/sf-workflow/github-pr-cli.sh'

/**
 * The read-only commands the harness itself tells the agent to run at every workflow step
 * (#947). Undeclared, each one asked the developer for permission, all day, in every project
 * not running in bypass mode. Commands that change a ticket, a board or a pull request stay out.
 */
export const HARNESS_ALLOWED_COMMANDS: readonly string[] = [
  `Bash(${WORKFLOW_CLI} status *)`,
  `Bash(${WORKFLOW_CLI} next *)`,
  // Where work stands by its content, whatever became of its commits (#1441): both only read git and the pull requests.
  `Bash(${WORKFLOW_CLI} work-present *)`,
  `Bash(${WORKFLOW_CLI} content-behind *)`,
  // The branch a ticket starts from and its pull request targets (#1434), read from the lines (#1433): both only read, and change nothing.
  `Bash(${WORKFLOW_CLI} base-branch *)`,
  'Bash(sf workflow line list)',
  'Bash(sf workflow line list *)',
  // The milestone gate of a line (#1436) only reads the milestones and their open tickets, and changes nothing: `ready-pr` runs it itself.
  'Bash(sf workflow line gate)',
  'Bash(sf workflow line gate *)',
  `Bash(${WORKFLOW_CLI} help)`,
  `Bash(${BOARD_CLI} help)`,
  `Bash(${PR_CLI} help)`,
  ...['status', 'get-ticket', 'get-labels', 'get-complexity', 'get-parent', 'get-issue-type', 'list', 'list-incomplete-children'].map((command) => `Bash(${BOARD_CLI} ${command} *)`),
  'Bash(sf status *)',
  'Bash(sf agents list *)',
  // The consent to delegate ticket delivery is read at the start of a session (#1026); `allow`, `decline` and `clear` still ask.
  'Bash(sf agents delegation status)',
  'Bash(sf agents delegation status *)',
  // Reading a route and the measured outcomes changes nothing (#1035). `sf agents outcome record` and `mark`, and the forms of
  // `sf agents route` that write a route record (`--record`, `--retry-of`), write evidence the routing acts on, so they ask:
  // the read form is allowed here, the writing forms are in HARNESS_ASK_COMMANDS, which the host evaluates first.
  'Bash(sf agents route *)',
  'Bash(sf agents routing report)',
  'Bash(sf agents routing report *)',
  // The queue of full test runs (#1330): its status only reads the line and the recorded green runs. `run` runs a command, so it asks
  // (no pattern is allowed for it), and `limit` writes the manifest, so it asks too (HARNESS_ASK_COMMANDS).
  'Bash(sf ci queue status)',
  'Bash(sf ci queue status *)',
  // Where each kind of CI work runs and the declared resources (#1415): both only read the manifest. Never `sf ci placement *` or `sf ci resources *`, so a
  // command a later ticket adds under them is not pre-approved: `sf ci policy set` writes the manifest and asks (HARNESS_ASK_COMMANDS).
  'Bash(sf ci placement)',
  'Bash(sf ci placement --json*)',
  'Bash(sf ci resources list)',
  'Bash(sf ci resources list *)',
  // What an executor recorded about the machines the project lends (#1423): the journal of this clone and the manifest are read, nothing is written and the network is
  // never reached. `sf ci events` has no verb under it, so it is allowed whole; `sf ci report` reads the forge and still asks.
  'Bash(sf ci events)',
  'Bash(sf ci events *)',
  // Reading the declared dependency scan and the developer's scan choice changes nothing (#1386, #1387). The commands that record the
  // choice, or the answer to a difference in `.molten/project.json`, are the developer's: they are in HARNESS_ASK_COMMANDS.
  'Bash(sf security status)',
  'Bash(sf security status *)',
  'Bash(sf security scan status)',
  'Bash(sf security scan status *)',
  // Classifying the blockers of a pull request reads (the report of a run, the diff of the pull request) and writes no ticket, no file and no comment (#1523):
  // it is allowed like `sf security status`. `sf security ticket` is not: it files and edits tickets, so it asks (it is in no list, and a permission pattern
  // for it is never added).
  'Bash(sf security classify)',
  'Bash(sf security classify *)',
  'Bash(gh project item-list *)',
  'Bash(gh project view *)',
  'Bash(gh project field-list *)'
]

const JIRA_CLI = '.claude/skills/sf-tool-jira/jira-cli.sh'
/** The reads of the releases, by their second word. `milestone` alone is never allowed: `create`, `assign`, `associate` and `readiness` are under it, and they ask. */
const JIRA_MILESTONE_READS = ['list', 'show', 'scope', 'of', 'open-tickets', 'progress'].map((command) => `milestone ${command}`)
/**
 * The same for the board of a Jira project (#1578, #1582), which alone gets them: what reads tickets, releases or the Jira project, and writes nothing in Jira.
 * `find-tickets` and `inspect-srs-tickets` also tidy the notes this clone keeps in `.git/saasfoundry` of the tickets it sent. What writes asks, and so do
 * `provision` and `normal-text`: that one prints the file it is given, so allowed it would read any file of the machine without a prompt.
 * A spec sorts every command of `jira-cli.sh help` into allowed or asks, so a new one cannot be forgotten.
 */
export const JIRA_ALLOWED_COMMANDS: readonly string[] = [
  ...['help', 'capabilities', 'whoami', 'verify', 'describe', 'list', 'credentials', 'milestone list'].map((command) => `Bash(${JIRA_CLI} ${command})`),
  ...[
    'capabilities',
    'verify',
    'describe',
    'list',
    'status',
    'get-ticket',
    'get-labels',
    'get-complexity',
    'get-parent',
    'get-issue-type',
    'list-incomplete-children',
    'list-children',
    'inspect-srs-tickets',
    'find-tickets',
    'get-ui-validation',
    'credentials',
    ...JIRA_MILESTONE_READS
  ].map((command) => `Bash(${JIRA_CLI} ${command} *)`)
]

const allowedCommandsOf = (tool: string | undefined): readonly string[] => (tool === 'jira' ? [...HARNESS_ALLOWED_COMMANDS, ...JIRA_ALLOWED_COMMANDS] : HARNESS_ALLOWED_COMMANDS)

/** Rules an earlier build of this branch pre-approved and a refresh takes away again: the commands ask. */
export const HARNESS_REVOKED_COMMANDS: readonly string[] = ['Bash(sf agents outcome mark *)', 'Bash(sf agents outcome record *)']

/**
 * The forms of an allowed command that write evidence the routing acts on. A permission pattern cannot say "not this
 * flag", so `sf agents route *` stays allowed for reading and these ask: Claude Code evaluates `ask` before `allow`.
 * The flag comes right after `route` or after other options, hence two patterns each.
 *
 * Then the choices that are the developer's (#1387): whose dependency scan the project runs (`sf security scan keep|replace|clear`), and
 * which declaration stands when `.molten/project.json` differs (`sf security declare --molten …`). They ask, and the guard hook refuses
 * them to a delegated agent, as it refuses the delegation consent (`tool-call-guard.ts`).
 *
 * And the creation of a line (#1437): `sf workflow line create` pushes a branch to origin and writes the rulesets that protect it, which
 * are the developer's and the session's to do. It asks, whatever its flags are: a pattern cannot say "not `--dry-run`", and a plan that
 * is read first is read by a person who is there. The guard hook refuses the forms that change something to a delegated agent.
 *
 * Keeping the lines current (#1438): `sf workflow line sync` rebases or merges the milestone and stream lines and pushes them with a lease,
 * which rewrites what other clones hold. It asks on the same terms as the creation of a line, and the guard hook refuses a real run to a
 * delegated agent while `--dry-run` stays allowed. Moving a ticket to another milestone's line (#1439, `sf workflow line move`) changes a milestone, the base
 * of a pull request and pushes a new branch: it asks on the same terms. So does landing a line (#1440, `sf workflow line land`), which pushes the line with a lease, opens a
 * landing pull request, retargets the pull requests into the line and deletes it. Each command of the family adds one verb to `LINE_WRITE_VERBS` here and one row of `LINE_WRITES` there.
 * The same command is reached by the other ways a project runs its CLI (the binary the package installs, `npx`, this repository's own
 * `bin/sf.js`): each asks too, since a pattern names the program as it is written. A `--` between the words is not matched by a pattern: the guard
 * hook reads the words, and refuses it to a delegated agent all the same.
 */
const LINE_WRITE_VERBS = ['create', 'sync', 'move', 'land'] as const
const LINE_ENTRY_POINTS = ['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'] as const

export const HARNESS_ASK_COMMANDS: readonly string[] = [
  ...['--record', '--retry-of'].flatMap((flag) => [`Bash(sf agents route ${flag}*)`, `Bash(sf agents route * ${flag}*)`]),
  ...['keep', 'replace', 'clear'].flatMap((action) => [`Bash(sf security scan ${action})`, `Bash(sf security scan ${action} *)`]),
  'Bash(sf security declare --molten*)',
  'Bash(sf security declare * --molten*)',
  ...LINE_ENTRY_POINTS.flatMap((entry) => LINE_WRITE_VERBS.map((verb) => `Bash(${entry} workflow line ${verb}*)`)),
  // The limit of full runs is written to the manifest (#1330): the developer records it, with `sf ci queue limit`.
  'Bash(sf ci queue limit*)',
  'Bash(sf ci queue limit *)',
  // Where each kind of CI work runs is the developer's choice (#1415): `sf ci policy set` shows the placement and writes it to the manifest on their
  // validation, so it asks, whatever its flags (a pattern cannot say "not `--dry-run`"), by each way a project runs its CLI. The guard hook refuses
  // a real run to a delegated agent (`tool-call-guard.ts`).
  ...LINE_ENTRY_POINTS.map((entry) => `Bash(${entry} ci policy set*)`),
  // The CI definitions are written from that placement (#1419): `sf ci generate` rewrites the GitHub workflow, so it asks on the same terms, whatever its flags.
  // The guard hook refuses a real run to a delegated agent and lets `--dry-run` through (`tool-call-guard.ts`).
  ...LINE_ENTRY_POINTS.map((entry) => `Bash(${entry} ci generate*)`),
  // A machine the developer lends (#1420): `sf ci machine analyze` logs in to it over SSH and `sf ci machine commit` records what its owner commits of it, so
  // each asks on the same terms, whatever its flags. `sf ci machine join` records how the machine joins the CI and renders the kit that registers it as a
  // runner (it connects to nothing and never sees a token), and asks the same way. `sf ci machine verify` (#1423) logs in to it over SSH, read-only, to say
  // whether the limits of its commitment are in effect, and asks too. `sf ci machine remove` (#1421) takes a machine out of the manifest and moves the work that
  // ran on it, and asks on the same terms. The guard hook refuses a real run of the five to a delegated agent and lets `--dry-run` through.
  ...LINE_ENTRY_POINTS.flatMap((entry) => [
    `Bash(${entry} ci machine analyze*)`,
    `Bash(${entry} ci machine commit*)`,
    `Bash(${entry} ci machine join*)`,
    `Bash(${entry} ci machine verify*)`,
    `Bash(${entry} ci machine remove*)`
  ])
]

/**
 * The commands an earlier release wrote and a merge of the harness hooks replaces: each test recognises one
 * released string, and a command that matches none is the project's own and stays. Add a test here when a
 * release changes a hook command, so the merge, which only adds a command whose exact string is missing, does
 * not leave the old one next to the new.
 *
 * - the bare-`sf` capture command the first build wrote (#1035);
 * - the bare `sf status` SessionStart command, which runs whatever `sf` comes first on the PATH (#1103);
 * - the v1.2.0 capture and guard commands, which exited silently when the CLI they reached could not run them (#1228);
 * - any guard line the harness wrote that is not today's, released or not, recognised by the frame every one shares (#1486).
 *
 * A superseded command's group keeps its place: the merge puts the replacement where it stood.
 */
export const HARNESS_SUPERSEDED_COMMANDS: readonly ((command: unknown) => boolean)[] = [isLegacyCaptureCommand, isLegacySessionStartCommand, isLegacyGuardCommand]

export const HARNESS_SUPERSEDED_HOOKS = { supersedes: (command: string): boolean => HARNESS_SUPERSEDED_COMMANDS.some((supersedes) => supersedes(command)) }

/** Merge the harness hooks and permission rules, those of the ticket tool included, into `<targetPath>/.claude/settings.json`; an unreadable file throws. */
export async function mergeHarnessSettings(targetPath: string, tool?: string): Promise<void> {
  await mergeClaudeSettingsHooks(targetPath, HARNESS_HOOKS, HARNESS_SUPERSEDED_HOOKS)
  await mergeClaudeSettingsPermissions(targetPath, allowedCommandsOf(tool), HARNESS_REVOKED_COMMANDS, HARNESS_ASK_COMMANDS)
}

export const HARNESS_SETTINGS_PATH = '.claude/settings.json'
export const HARNESS_SETTINGS_SIDECAR_SUFFIX = '.saasfoundry.new'

export interface RenderHarnessSettingsOptions {
  /**
   * Take away the rules a pre-release build had pre-approved (`HARNESS_REVOKED_COMMANDS`). Off by default:
   * the merge `sf update` runs on every run only adds, and never removes a rule the project may have added
   * on purpose. Only the one-shot harness v4 -> v5 migration and `sf agents refresh` turn it on, and say
   * which rules they removed.
   */
  revoke?: boolean
  /** `workflow.tool` of the project: a Jira project also gets the commands of its board that only read. */
  tool?: string
}

/**
 * The settings text with the harness hooks and permissions merged in, as a pure function of the text
 * the project has. `existing` undefined means no file: the render is the harness's own settings, the
 * content of the scaffold templates. An `error` says why the text cannot be merged (it reads after the
 * file name: "is not valid JSON", "has `hooks` that is not an object"), never throws. `removed` names the
 * rules `revoke` took away.
 */
export function renderHarnessSettings(existing?: string, { revoke = false, tool }: RenderHarnessSettingsOptions = {}): { content: string; changed: boolean; removed: string[] } | { error: string } {
  let settings: Record<string, unknown> = {}
  if (existing !== undefined && existing.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(existing)
    } catch {
      return { error: 'is not valid JSON' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { error: 'is not a JSON object' }
    settings = parsed as Record<string, unknown>
  }
  const before = JSON.stringify(settings)
  let removed: string[]
  try {
    mergeHooksInto(settings, HARNESS_HOOKS, HARNESS_SUPERSEDED_HOOKS)
    removed = mergePermissionsInto(settings, allowedCommandsOf(tool), revoke ? HARNESS_REVOKED_COMMANDS : [], HARNESS_ASK_COMMANDS).revoked
  } catch (error) {
    if (error instanceof ClaudeSettingsShapeError) return { error: error.message }
    throw error
  }
  return { content: `${JSON.stringify(settings, null, 2)}\n`, changed: existing === undefined || !existing.trim() || JSON.stringify(settings) !== before, removed }
}

/**
 * - `created`: no settings file yet, the harness's own was written;
 * - `merged`: the project's file gained hooks or rules, and kept everything it had (bar the rules `removed`,
 *   when the sync was asked to revoke);
 * - `unchanged`: nothing to add, the file was not touched;
 * - `sidecar`: the file is a link, not valid JSON or not shaped like settings (a `hooks` that is an array,
 *   a `permissions.allow` that is a string), so it was left as it is and the merged proposal went to
 *   `settings.json.saasfoundry.new` for the developer to reconcile;
 * - `skipped`: the location cannot be written safely (a linked `.claude`, a directory in place of the file).
 */
export type HarnessSettingsStatus = 'created' | 'merged' | 'unchanged' | 'sidecar' | 'skipped'

export interface HarnessSettingsResult {
  /** Project-relative path of the settings file. */
  path: string
  status: HarnessSettingsStatus
  /** Project-relative path of the proposal, for a `sidecar`. */
  sidecar?: string
  /** Why a file was not merged, for a `sidecar` or a `skipped`. */
  reason?: string
  /** The pre-release rules the sync took away (it was asked to revoke): each one is named in the summary. */
  removed?: string[]
}

async function lstatOrUndefined(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const settingsPathOf = (root: string): string => (root === '.' ? HARNESS_SETTINGS_PATH : `${root}/${HARNESS_SETTINGS_PATH}`)

export interface SyncHarnessSettingsOptions extends RenderHarnessSettingsOptions {
  /** Report what would happen and write nothing. */
  dryRun?: boolean
}

/**
 * Bring `<projectDir>/<root>/.claude/settings.json` up to the harness hooks and permissions, without
 * taking anything away from the project: its own keys, hooks and rules stay, a file with nothing to
 * add is not rewritten. The one exception is the pre-release rules, removed only when the caller asks
 * (`revoke`) and then named in the result. The file is user-owned, so one that cannot be merged in
 * place — a link, a hard link, text that is not a JSON object, a `hooks` or `permissions` the merge
 * would have to overwrite — is left untouched and the proposal is written next to it in
 * `settings.json.saasfoundry.new`; nothing here throws for the state of that file.
 */
export async function syncHarnessSettings(projectDir: string, root = '.', { dryRun = false, revoke = false, tool }: SyncHarnessSettingsOptions = {}): Promise<HarnessSettingsResult> {
  const path = settingsPathOf(root)
  const settingsPath = join(projectDir, path)
  const sidecarPath = `${settingsPath}${HARNESS_SETTINGS_SIDECAR_SUFFIX}`
  const sidecar = `${path}${HARNESS_SETTINGS_SIDECAR_SUFFIX}`

  const claudeDir = await lstatOrUndefined(join(projectDir, root, '.claude'))
  if (claudeDir && (claudeDir.isSymbolicLink() || !claudeDir.isDirectory())) return { path, status: 'skipped', reason: '.claude is a symbolic link or not a directory' }

  const file = await lstatOrUndefined(settingsPath)
  let existing: string | undefined
  let blocked: string | undefined
  if (file) {
    if (!file.isSymbolicLink() && !file.isFile()) return { path, status: 'skipped', reason: 'is not a regular file' }
    if (file.isSymbolicLink() || file.nlink > 1) {
      blocked = file.isSymbolicLink() ? 'is a symbolic link' : 'is a hard-linked file'
      // The proposal starts from what the link leads to, when that is readable.
      existing = await readFile(settingsPath, 'utf8').catch(() => undefined)
    } else {
      existing = await readFile(settingsPath, 'utf8')
    }
  }

  const rendered = renderHarnessSettings(existing, { revoke, tool })
  if (!('error' in rendered) && !rendered.changed) return { path, status: 'unchanged' }
  if ('error' in rendered) blocked ??= rendered.error

  if (blocked) {
    // A proposal needs a text to start from: the harness's own settings when the file cannot be read as settings.
    const proposal = 'error' in rendered ? renderHarnessSettings(undefined, { revoke, tool }) : rendered
    if ('error' in proposal) return { path, status: 'skipped', reason: proposal.error }
    const target = await lstatOrUndefined(sidecarPath)
    if (target && (target.isSymbolicLink() || !target.isFile() || target.nlink > 1)) return { path, status: 'skipped', reason: `${sidecar} is a link or not a regular file` }
    if (!dryRun && (await readFile(sidecarPath, 'utf8').catch(() => undefined)) !== proposal.content) await writeSettingsText(sidecarPath, proposal.content)
    return { path, status: 'sidecar', sidecar, reason: blocked }
  }

  const { content, removed } = rendered as { content: string; removed: string[] }
  const created = existing === undefined || !existing.trim()
  if (!dryRun) await writeSettingsText(settingsPath, content)
  return { path, status: created ? 'created' : 'merged', ...(removed.length > 0 ? { removed } : {}) }
}

/**
 * The project-relative directories whose `.claude/settings.json` the harness keeps (#935): where the
 * project has Claude Code and a harness the CLI manages.
 *
 * - none without a harness, with `managed: false` (common deposits only) or with a declaration that
 *   leaves Claude Code out; a legacy project that declares no agents is Claude Code's;
 * - none for a reference-only adoption, whose instructions ask the agent not to change hooks or permissions;
 * - the project root, and for a multirepo project its root and each app repository that has a `.claude`
 *   (a monorepo has a single `.claude`, at its root).
 */
export async function claudeSettingsRoots(projectDir: string, manifest: SaaSFoundryManifest): Promise<string[]> {
  const harness = manifest.modules?.harness
  if (!harness || harness.managed === false) return []
  if (harness.agents?.length && !harness.agents.includes('claude-code')) return []

  const candidates = manifest.structure === 'multirepo' ? ['.', `apps/${manifest.projectName}-api`, `apps/${manifest.projectName}-web`] : ['.']
  const roots: string[] = []
  for (const root of candidates) {
    // Only the project root of a monorepo or a single repository gets a `.claude` it does not have yet.
    if (manifest.structure === 'multirepo') {
      const claudeDir = await lstatOrUndefined(join(projectDir, root, '.claude'))
      if (!claudeDir?.isDirectory()) continue
    }
    if (await isReferenceOnlyAdoption(join(projectDir, root), root === '.' ? manifest.fileHashes : undefined)) continue
    roots.push(root)
  }
  return roots
}

/**
 * The scaffold templates a generated project starts its `.claude/settings.json` from (#935): each holds the render of a project
 * with no settings file, which a spec checks.
 */
export const SCAFFOLD_SETTINGS_TEMPLATES: readonly string[] = [
  'scaffolds/overlays/monorepo/root/.claude/settings.json',
  'scaffolds/blueprints/api/.claude/settings.json',
  'scaffolds/blueprints/web/.claude/settings.json'
]

/** The package of the CLI's own repository, the one place the scaffold templates live. */
const CLI_PACKAGE = 'saasfoundryai-cli'

export interface ScaffoldSettingsResult {
  /** The templates the sync rewrote (or would rewrite, in a dry run). */
  written: string[]
  /** A template that could not be merged: it is left as it is. */
  warnings: string[]
}

/**
 * In the CLI's own repository, bring the scaffold settings templates up to the harness hooks and permissions, the way
 * `syncHarnessSettings` does for the project's settings (#1486): an earlier guard line is replaced where it stood, a
 * template with nothing to add is not rewritten. A change of a harness hook used to leave them behind, and the builder
 * re-rendered them by hand. Any other project has no templates, and nothing is read but its `package.json`.
 */
export async function syncScaffoldSettingsTemplates(projectDir: string, { dryRun = false }: { dryRun?: boolean } = {}): Promise<ScaffoldSettingsResult> {
  const result: ScaffoldSettingsResult = { written: [], warnings: [] }
  try {
    const manifest = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8')) as { name?: unknown }
    if (manifest.name !== CLI_PACKAGE) return result
  } catch {
    return result
  }
  for (const template of SCAFFOLD_SETTINGS_TEMPLATES) {
    const path = join(projectDir, template)
    const file = await lstatOrUndefined(path)
    if (!file) continue
    if (file.isSymbolicLink() || !file.isFile() || file.nlink > 1) {
      result.warnings.push(`${template} is a link or not a regular file: left as it is.`)
      continue
    }
    const rendered = renderHarnessSettings(await readFile(path, 'utf8'), { revoke: true })
    if ('error' in rendered) {
      result.warnings.push(`${template} ${rendered.error}: left as it is.`)
      continue
    }
    if (!rendered.changed) continue
    if (!dryRun) await writeSettingsText(path, rendered.content)
    result.written.push(template)
  }
  return result
}

/** Sync every root the harness keeps settings for. Nothing is written in a dry run. */
export async function syncHarnessSettingsForProject(projectDir: string, manifest: SaaSFoundryManifest, options: SyncHarnessSettingsOptions = {}): Promise<HarnessSettingsResult[]> {
  const results: HarnessSettingsResult[] = []
  for (const root of await claudeSettingsRoots(projectDir, manifest)) results.push(await syncHarnessSettings(projectDir, root, { tool: manifest.workflow?.tool, ...options }))
  return results
}

export interface HarnessSettingsSummaryLine {
  text: string
  /** A sidecar or a skip asks the developer to act; a merge is informational. */
  needsAttention: boolean
}

/** Why a pre-release rule is taken away, for the line that names it. */
const REVOKED_REASON = 'a pre-release build had pre-approved it, and the harness keeps that command asking because it writes evidence the routing acts on'

/**
 * One line per result that changed or needs the developer, and one more for each pre-release rule a sync
 * was asked to revoke and removed; a file already up to date is not mentioned.
 */
export function summarizeHarnessSettings(results: HarnessSettingsResult[], { dryRun = false }: { dryRun?: boolean } = {}): HarnessSettingsSummaryLine[] {
  return results
    .filter((result) => result.status !== 'unchanged')
    .flatMap((result): HarnessSettingsSummaryLine[] => {
      switch (result.status) {
        case 'sidecar':
          return [
            {
              needsAttention: true,
              text: `${result.path} ${result.reason}: left as it is. ${dryRun ? 'Would write' : 'Wrote'} the merged proposal to ${result.sidecar} — review it and merge what you want.`
            }
          ]
        case 'skipped':
          return [{ needsAttention: true, text: `${result.path} ${result.reason}: left as it is; the delegation capture and guard hooks were not added.` }]
        case 'created':
          return [{ needsAttention: false, text: `${result.path}: ${dryRun ? 'would be written' : 'written'} with the delegation capture and guard hooks and the harness permissions.` }]
        default: {
          const removed = result.removed ?? []
          return [
            {
              needsAttention: false,
              text: `${result.path}: delegation capture and guard hooks and harness permissions ${dryRun ? 'would be merged in' : 'merged in'}; your own keys, hooks and rules are kept${removed.length > 0 ? ', except the rule named below' : ''}.`
            },
            ...removed.map((rule) => ({ needsAttention: true, text: `${result.path}: ${dryRun ? 'would remove' : 'removed'} the rule ${rule}: ${REVOKED_REASON}.` }))
          ]
        }
      }
    })
}

/** Print the summary lines of a sync. */
export function logHarnessSettings(results: HarnessSettingsResult[], options: { dryRun?: boolean } = {}): void {
  for (const line of summarizeHarnessSettings(results, options)) console.log((line.needsAttention ? chalk.yellow : chalk.gray)(`  ${line.text}`))
}

/** The dry-run listing of what a sync would change (#938 preview shape). */
export function previewHarnessSettings(results: HarnessSettingsResult[]): ModuleMigrationPreview[] {
  return results
    .filter((result) => result.status !== 'unchanged')
    .map((result) => ({
      action: result.status === 'created' ? 'create' : result.status === 'merged' ? 'merge' : result.status === 'sidecar' ? 'propose' : 'keep',
      source: result.path,
      ...(result.sidecar ? { target: result.sidecar } : {}),
      reason:
        result.status === 'sidecar' || result.status === 'skipped'
          ? `${result.reason}: the file stays as it is${result.sidecar ? `, the merged proposal goes to ${result.sidecar}` : ''}`
          : `delegation capture and guard hooks and harness permissions are added; your own keys, hooks and rules are kept${
              result.removed?.length
                ? `, except ${result.removed.length === 1 ? 'this rule, which is removed' : 'these rules, which are removed'}: ${result.removed.join(', ')} (${REVOKED_REASON})`
                : ''
            }`
    }))
}
