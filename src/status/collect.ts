import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'

import { type CliChannel, isCliSourceRepository } from '../cli-channel'
import type { ManagedFileState } from '../harness/agent-instructions'
import { declaredAgents as harnessAgents } from '../harness/agent-registry'
import { inspectTierAgents } from '../harness/agent-support'
import { captureErrorWindowStart, readCaptureErrors, type CaptureErrorSummary } from '../harness/capture-errors'
import { type PrReadyGate, resolvePrReadyGate } from '../ci/pr-ready-gate'
import { type DelegationState, loadDelegationState } from '../harness/delegation'
import { captureStanding, type CaptureProbe, type CaptureState } from '../harness/delegation-hooks'
import { readLedger, resolveLedgerDir } from '../harness/delegation-ledger'
import { guardStanding, type GuardProbe, type GuardState } from '../harness/guard-hook'
import { DEFAULT_SHELL_SHAPE, recordedShellShape } from '../harness/shell-guard-mode'
import type { ShellShapeMode } from '../harness/tool-call-guard'
import { newerListedVersion } from '../harness/model-prices'
import { readProjectRouting } from '../harness/project-routing'
import { declaredVersionKey, familyOf, isFamilyAlias } from '../harness/model-versions'
import { isRoutingProvider, ROUTING_GRID_VERSION, shipsFamilyAliases, type RoutingOverrides } from '../harness/routing-grid'
import { appliedMove, emptyLocalRouting, listLocalAdjustments, listLocalHolds, readLocalRouting } from '../harness/routing-local'
import { pricingOf } from '../harness/routing-runtime'
import { estimatedPrices, notEstimatedPrices, versionlessRuns, type EstimatedPrice, type NotEstimatedPrice } from '../harness/routing-versions'
import { pullRequestGateApplies } from '../lines/pull-requests'
import { type LocalCiGateResult, resolveLocalCiGate } from '../local-ci-gate'
import { readMoltenCiJobs } from '../molten-pipeline'
import { canConnect, DEFAULT_PORTS } from '../ports'
import { classifyProjectCapabilities, type ProjectCapabilities } from '../project-capabilities'
import { detectProjectScans } from '../installers/dependency-scan-detection'
import { readScanChoice, scanChoiceApplies } from '../installers/dependency-security-choice'
import { readMoltenSecurity } from '../security/molten-security'
import { type DependencyScanDeclaration, type ScanChoiceRecord, harnessScanDeclaration, harnessScanInstalled, parseDeclaration, sameDeclaration, scanRepositories } from '../security/scan-declaration'
import type { HarnessAgent, SaaSFoundryManifest } from '../types'
import { readManifest } from '../utils'
import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'
import { collectJiraCredentials, type JiraProbe, type StatusJiraCredentials } from './jira-credentials'
import { findJiraSiteLines, findJiraSiteManifests, type JiraSiteLine } from './jira-site'
import { collectInstructionDiagnostics, type InstructionDiagnostics } from './instruction-diagnostics'
import { collectStatusLines, type CollectLinesOptions, type StatusLines } from './lines'
import { collectPersonalSkills, type StatusPersonalSkills } from './personal-skills'
import { type DistTags, type DistTagsProbe, fetchDistTags, type ReleaseChannel, releaseChannelOf } from './release-channel'

export interface GitInfo {
  available: boolean
  branch?: string
  /** The current branch has no commits yet (a fresh `git init`). */
  unborn?: boolean
  isClean?: boolean
  ahead?: number
  behind?: number
  upstream?: string
  /** `owner/repo` of each GitHub-hosted remote, by remote name. */
  remotes?: Record<string, string>
  /** The remote `gh repo set-default` recorded, when one was. */
  ghDefaultRemote?: string
}

export interface ToolAvailability {
  name: string
  available: boolean
  version?: string
}

export interface StatusReport {
  projectRoot: string
  manifest: SaaSFoundryManifest | null
  manifestPath: string
  git: GitInfo
  tools: ToolAvailability[]
  checkedNetwork: boolean
  installedSkills: string[]
  /** The personal skills (`~/.claude/skills`) set against the project's (#1107); absent without a manifest. */
  personalSkills?: StatusPersonalSkills
  /** Derived installation profile. Optional only for callers constructing legacy reports. */
  capabilities?: StatusCapabilities | null
  /**
   * Whether the project's database answers. Absent when it was not asked — under
   * `--no-network`, or on a project that hosts no database of its own (#587).
   */
  database?: DatabaseReachability
  /** Instruction files the declared coding agents would miss or cut (#939). Optional for legacy reports. */
  instructions?: InstructionDiagnostics
  /** Where the workflow section of an instruction file still holds a `Project URL` line (#1577); absent unless the workflow tool is jira. */
  jiraSiteLines?: JiraSiteLine[]
  /** The manifests of the apps that still hold the URL of a site (#1577); absent unless the workflow tool is jira. */
  jiraSiteManifests?: string[]
  /** Which source holds the Jira credentials, and with the network whether Jira takes them (#1582); absent unless the workflow tool is jira. */
  jiraCredentials?: StatusJiraCredentials
  /** The developer's consent to delegate ticket delivery (#1026); absent on a project without a harness block. */
  delegation?: StatusDelegation
  /** The automatic routing of this clone (#1035); absent on a project without a harness block. */
  routing?: StatusRouting
  /** The local CI pipeline the project declares in `.molten/project.json` (#943); absent without that file. */
  localCi?: StatusLocalCi
  /** The commit statuses the local CI gate requires and where that list comes from (#1104); absent unless the project has a workflow and its code is on GitHub. */
  localCiGate?: LocalCiGateResult
  /**
   * The pull-request-ready gate the placement gives (#1417): which check makes a pull request ready (the local statuses, or the required checks of the
   * base branch on GitHub), where it is placed, and why when the placement could not be used. `localCiGate` stays what it was, the local statuses.
   */
  prReadyGate?: PrReadyGate
  /** The dependency scan the project declares in its manifest and in `.molten/project.json` (#1386); absent without a manifest. */
  dependencyScan?: StatusDependencyScan
  /** The CLI that produced this report (#1103); absent for a caller that does not say which CLI runs. */
  cli?: StatusCli
  /**
   * The release line, the working branch, the milestone lines and the streams, each with its distance from the line before it and its open
   * pull requests (#1442); absent for a project without a line besides its working branch, and outside a Git checkout.
   */
  lines?: StatusLines
}

/**
 * The CLI that runs `sf status`, and what the project's checkout says about it. Nothing here runs a
 * process: the caller hands in the running version and channel, the rest is read from the file system.
 */
export interface StatusCli {
  /** Version of the running CLI (`package.json`). */
  version: string
  channel: CliChannel
  /** `currentVersion` of the harness installer the running CLI ships: the newest harness it knows how to install. */
  harnessCurrentVersion?: number
  /** The project root is the SaaSFoundryAI CLI's own source repository (`isCliSourceRepository`). */
  sourceRepository: boolean
  /** Only on the CLI source repository: how `dist/` stands against `src/`. */
  build?: StatusCliBuild
  /** The npm channel the running version follows (#1401); absent for a development checkout, which follows its sources, and for a version that is no semver. */
  release?: StatusCliRelease
}

/**
 * The npm channel of the running CLI and what the registry says about it (#1401). The channel is read from the version alone, so it
 * is known offline: a release candidate `X.Y.Z-N` follows `next`, a public `X.Y.Z` follows `latest`.
 */
export interface StatusCliRelease {
  channel: ReleaseChannel
  /**
   * The dist-tags of the package on the public npm registry. Absent when the registry was not asked (`--no-network`), `null` when
   * it was asked and did not answer in time.
   */
  distTags?: DistTags | null
}

/** `dist/index.js` against the newest file under `src/` (tests excluded), as modification times. */
export interface StatusCliBuild {
  /** Absent when the build is missing. */
  distMtimeMs?: number
  newestSourceMtimeMs?: number
  /** Path of the newest source file, relative to the root. */
  newestSource?: string
}

/** The effective consent with both layers, or why it could not be read: status never fails on it. */
export type StatusDelegation = DelegationState | { error: string }

/** One tier agent a refresh would write, and where it stands on disk (#933); see `classifyManagedFile`. */
export interface StatusTierAgent {
  path: string
  state: ManagedFileState
}

/** What `modules.harness.routing` replaces in the shipped grid (#933): the kinds sent to another tier, and the tiers given other candidates. */
export interface StatusRoutingOverrides {
  kinds: { kind: string; tier: string }[]
  /**
   * `pinned` (#1516): the coding agents whose candidate for the tier names a full model id where the shipped grid names a family alias, so the tier
   * runs that version and not the version Claude Code resolves for the family. Absent when the project pins nothing. `newer` is the newest version the
   * price catalogue lists after the pinned one, with the `family` whose alias follows it: said when the pin is older than a listed version, so a
   * project that only wanted another effort knows how to follow the family again.
   */
  tiers: { tier: string; providers: string[]; pinned?: { provider: string; model: string; newer?: string; family?: string }[] }[]
}

/**
 * Where the routing stands in this clone: the grid and the project's overrides it is rendered from, the
 * tier agents on disk (#933), the moves the automatic adjustment made that nobody promoted yet, and
 * whether the hooks that record every delegation are in place (#1035). Status never fails on it, and
 * never runs the project's code to know it.
 */
export interface StatusRoutingState {
  /** Version of the routing grid this CLI ships: the one the tier agents are compared with. */
  gridVersion: number
  overrides: StatusRoutingOverrides
  /** The tier agents a refresh would write for the declared coding agents the grid routes. */
  tierAgents: StatusTierAgent[]
  /** Why `tierAgents` is empty although agents are declared: overrides that do not render, or an unreadable private inventory. */
  tierAgentsIssue?: string
  adjustment: 'on' | 'off'
  /** The automatic moves of this clone; `lapsed` marks one whose tiers run other candidates now, which is not applied. */
  adjustments: { kind: string; provider: string; tier: string; from: string; action: string; at: string; lapsed?: boolean }[]
  /** Kinds the adjustment looked at and left where they are, with the reason (also in the log of the local layer). */
  holds: { kind: string; provider: string; reason: string; since: string }[]
  /** Each declared agent's capture hook, and the CLI it reaches when one resolves (#1228). */
  capture: { agent: string; state: CaptureState; cli?: string; cliVersion?: string }[]
  /**
   * Whether the PreToolUse guard hook (#1106), which refuses an agent's own bypass of a guard, is declared for each
   * declared coding agent and could run. Optional for a caller that builds a report by hand.
   */
  guard?: { agent: string; state: GuardState; cli?: string; cliVersion?: string }[]
  /**
   * What the guard hook does with a shell line that is not one plain command (#1251): `modules.harness.guard.shellShape`,
   * `refuse` when the manifest records nothing. Optional for a caller that builds a report by hand.
   */
  shellShape?: ShellShapeMode
  /**
   * The failures the capture hooks logged in the last 7 days (#1105): a hook that fails leaves no other trace, since
   * the host discards its output. Optional for a caller that builds a report without reading the log.
   */
  captureErrors?: CaptureErrorSummary
  /**
   * The coding agents whose runs of the last 7 days include some that carry no version (#1516): the host reported none, or an id that cannot be
   * mapped. Such a run counts in no window, so the routing learns nothing from it. Absent when every recent run names its version, and for a caller
   * that builds a report without reading the ledger.
   */
  versionless?: { provider: string; runs: number; unversioned: number }[]
  /**
   * The versions of the last 7 days that the price table of this CLI does not list, with the version each was priced as (#1518): their cost is an
   * estimate, shown apart in the report and said in the log line of a decision that stands on it. Absent when every recent run is priced for its own
   * version, and for a caller that builds a report without reading the ledger.
   */
  estimatedPrices?: { version: string; pricedAs: string; family: string; runs: number }[]
  /**
   * The versions of the last 7 days left unpriced on purpose (#1518): the table does not list them and their name is plainly of another family than the
   * one their tier names (an Opus on a `sonnet` tier), so no price stood in. Absent when there are none.
   */
  notEstimatedPrices?: { version: string; family: string; ofFamily: string; runs: number }[]
}
export type StatusRouting = StatusRoutingState | { error: string }

/**
 * The local CI pipeline the project declares (#943): MoltenTerm's `.molten/project.json`, with the number of
 * jobs it runs. A file that declares no job in `ci.jobs` is no pipeline: the npm suite is the heavy validation
 * (#1155). Status reads that file only: it never runs `molten` or any project code, and a damaged file is said,
 * not raised.
 */
export type StatusLocalCi = { runner: 'molten'; jobs: number } | { runner: 'npm'; reason: 'no-ci-jobs' } | { error: string }

/** Where a repository's `.molten/project.json` stands against the scan the project declares (#1386). */
export interface StatusMoltenScan {
  /** `.`, or the repository of a multirepo (`apps/<name>-api`). */
  repository: string
  /** The file, relative to the project root. */
  file: string
  /**
   * `same`: its `ci.security` says what the project declares. `differs`: it says something else. `absent`: the file declares no
   * `ci.security`. `no-file`: the repository has no `.molten/project.json`. `unreadable`: it cannot be read as a pipeline.
   */
  state: 'same' | 'differs' | 'absent' | 'no-file' | 'unreadable'
  message?: string
}

/**
 * The dependency scan the project declares where tools read it (#1386): `security.scan` of the manifest, whether the harness's own scan is
 * installed, and how each repository's `.molten/project.json` stands against the declaration. Status reads the files only: it never runs
 * `molten` or any project code, and an unreadable file is said, not raised.
 */
export interface StatusDependencyScan {
  /** The harness's own scan (its script and the workflow that runs it) is installed in at least one repository. */
  installed: boolean
  /** `security.scan` of the manifest. */
  declared?: DependencyScanDeclaration
  /** Per repository, once there is a declaration to compare (the manifest's, or the harness's scan when it is installed). */
  molten: StatusMoltenScan[]
  /** Whose scan the project runs, once the developer said so (`security.choice`, #1387). */
  choice?: ScanChoiceRecord
  /**
   * The scans the project already has besides the harness's (a workflow that runs a scanner, a declaration), in a project the harness
   * installs a scan in. With no `choice`, they are why the harness installs none: the developer decides (`sf security scan keep|replace`).
   */
  found?: StatusExistingScan[]
}

/** A scan the project already has, as status reports it. */
export interface StatusExistingScan {
  repository: string
  source: 'workflow' | 'declaration'
  path: string
  check: string
  scanner: string
}

export interface StatusCapabilities extends ProjectCapabilities {
  reason: string
  previewCommand: string | null
}

export interface DatabaseReachability {
  port: number
  reachable: boolean
}

const FULL_PROFILE_PREVIEW = 'sf update --target-profile full --dry-run --json'

/** What the project root adds to the manifest when the profile is described. */
export interface DescribeCapabilitiesOptions {
  /** The root is the SaaSFoundryAI CLI's own source repository (`isCliSourceRepository`). */
  cliSourceRepository?: boolean
}

/** Turn the shared capability classification into stable, actionable status data. */
export function describeProjectCapabilities(manifest: SaaSFoundryManifest, options: DescribeCapabilitiesOptions = {}): StatusCapabilities {
  const classified = classifyProjectCapabilities(manifest)

  // The CLI repository runs the harness it ships and generates no application of its own: a full-profile
  // preview there would offer to scaffold a stack into the generator.
  if (options.cliSourceRepository && classified.effectiveProfile === 'harness') {
    return {
      ...classified,
      reason: 'SaaSFoundryAI CLI source repository: it runs the managed harness on itself and has no generated technical stack.',
      previewCommand: null
    }
  }

  switch (classified.effectiveProfile) {
    case 'full':
      return {
        ...classified,
        reason: 'Technical stack and managed collaboration harness are installed.',
        previewCommand: null
      }
    case 'stack':
      return {
        ...classified,
        reason: 'Valid partial profile: the technical stack is installed without a managed collaboration harness.',
        previewCommand: FULL_PROFILE_PREVIEW
      }
    case 'harness':
      return {
        ...classified,
        reason: 'Valid partial profile: the managed collaboration harness is installed without a technical stack.',
        previewCommand: FULL_PROFILE_PREVIEW
      }
    case 'projection':
      return {
        ...classified,
        reason: 'This checkout is a managed multirepo child; technical profile transitions run from the coordinator project.',
        previewCommand: null
      }
    case 'unknown':
      return {
        ...classified,
        reason: 'The manifest does not provide enough managed capability evidence to derive a profile.',
        previewCommand: null
      }
    case 'inconsistent':
      return {
        ...classified,
        reason: 'The manifest has contradictory or incomplete technical stack or collaboration harness markers.',
        previewCommand: null
      }
  }
}

/**
 * Where a generated project keeps its apps.
 *
 * Monorepo puts them at fixed paths; multirepo derives them from the project name. Getting
 * this wrong is silent — a check that looks in the wrong place reports a clean `ok`.
 */
export function appPaths(manifest: SaaSFoundryManifest | null): { api: string; web: string } | null {
  if (!manifest || manifest.structure === 'cli') return null
  if (manifest.structure === 'monorepo') return { api: path.join('apps', 'api'), web: path.join('apps', 'web') }
  return { api: path.join('apps', `${manifest.projectName}-api`), web: path.join('apps', `${manifest.projectName}-web`) }
}

export interface CollectOptions {
  checkNetwork?: boolean
  checkGh?: boolean
  /** Whether the project's CLI can run the capture hook; defaults to asking the CLI it resolves. Injectable for a spec that spawns nothing. */
  captureProbe?: CaptureProbe
  /** Whether the project's CLI can run the guard hook (#1106); defaults to the capture probe when only that one is injected, otherwise to asking the CLI it resolves. */
  guardProbe?: GuardProbe
  /** Version of the running CLI. Without it the report carries no `cli` block, and the CLI preconditions are left out. */
  cliVersion?: string
  /** Where the running CLI comes from; defaults to a published package. */
  cliChannel?: CliChannel
  /** `currentVersion` of the harness installer the running CLI ships. */
  harnessCurrentVersion?: number
  /** What the public npm registry says about the package (#1401), asked only when the network may be used; defaults to reading it. Injectable for a spec that reaches no registry. */
  distTagsProbe?: DistTagsProbe
  /** What the Jira adapter answers (#1582), asked on a Jira project only; defaults to running the one this CLI ships. Injectable for a spec that starts nothing. */
  jiraProbe?: JiraProbe
  /** The home directory whose `.claude/skills` holds the personal skills; defaults to the current user's (`$HOME`). Injectable for a spec. */
  userHome?: string
  /** The clock the capture error window is counted from; defaults to now. Injectable for a spec. */
  now?: () => Date
  /** The sources the lines are read from (#1442), the milestone and pull request lists, and the environment of git; the project's own by default. Injectable for a spec that spawns nothing. */
  lines?: Omit<CollectLinesOptions, 'network'>
}

function runSafe(cmd: string, cwd: string): string | null {
  try {
    return execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', ...LOCAL_PROBE_BOUNDS }).trim()
  } catch {
    return null
  }
}

function findGitDir(startDir: string): string | null {
  let cur = path.resolve(startDir)
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function collectGit(projectRoot: string): GitInfo {
  // Walk up ourselves instead of shelling out to `git rev-parse --is-inside-work-tree`:
  // under parallel jest workers the subprocess probe flaked in ~25% of runs.
  if (findGitDir(projectRoot) === null) return { available: false }

  // `symbolic-ref` names an unborn branch, where `rev-parse --abbrev-ref HEAD` exits 128, and
  // prints nothing on a detached HEAD, where rev-parse prints `HEAD` (#825)
  const branch = runSafe('git symbolic-ref --short -q HEAD', projectRoot) || undefined
  const unborn = branch !== undefined && runSafe('git rev-parse --verify -q HEAD', projectRoot) === null
  const statusShort = runSafe('git status --porcelain', projectRoot)
  const isClean = statusShort !== null ? statusShort.length === 0 : undefined
  const upstream = runSafe('git rev-parse --abbrev-ref --symbolic-full-name @{u}', projectRoot) ?? undefined

  let ahead: number | undefined
  let behind: number | undefined
  if (upstream) {
    const counts = runSafe(`git rev-list --left-right --count ${upstream}...HEAD`, projectRoot)
    if (counts) {
      const [b, a] = counts.split(/\s+/).map((n) => Number.parseInt(n, 10))
      if (!Number.isNaN(a)) ahead = a
      if (!Number.isNaN(b)) behind = b
    }
  }

  const { remotes, ghDefaultRemote } = collectRemotes(projectRoot)
  return { available: true, branch, ...(unborn ? { unborn } : {}), isClean, ahead, behind, upstream, remotes, ghDefaultRemote }
}

/** `owner/repo` of a GitHub remote URL (https, scp-style or ssh), or undefined. */
export function githubRepoOf(url: string): string | undefined {
  const match = /^(?:git@|ssh:\/\/(?:[^@/]+@)?|https?:\/\/(?:[^@/]+@)?)[^:/]+[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : undefined
}

function collectRemotes(projectRoot: string): { remotes?: Record<string, string>; ghDefaultRemote?: string } {
  const urls = runSafe("git config --get-regexp '^remote\\..*\\.url$'", projectRoot)
  if (!urls) return {}
  const remotes: Record<string, string> = {}
  for (const line of urls.split('\n')) {
    const match = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim())
    const repo = match ? githubRepoOf(match[2]) : undefined
    if (match && repo) remotes[match[1]] = repo
  }
  const resolved = runSafe("git config --get-regexp '^remote\\..*\\.gh-resolved$'", projectRoot)
  const ghDefaultRemote = resolved ? /^remote\.(.+)\.gh-resolved\s/.exec(resolved.split('\n')[0].trim())?.[1] : undefined
  return { remotes, ghDefaultRemote }
}

function listSkillsIn(skillsDir: string): string[] {
  if (!fs.existsSync(skillsDir)) return []
  return fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => {
      const entry = path.join(skillsDir, d.name)
      // fs.statSync follows symlinks — needed so contributors can symlink a
      // skill from scaffolds/skills-templates/ into .claude/skills/ without
      // it dropping out of `sf status`. d.isDirectory() alone returns false
      // for symlinks even when they point at a directory.
      let isDir: boolean
      try {
        isDir = fs.statSync(entry).isDirectory()
      } catch {
        return false
      }
      return isDir && fs.existsSync(path.join(entry, 'SKILL.md'))
    })
    .map((d) => d.name)
}

function collectInstalledSkills(projectRoot: string, manifest: SaaSFoundryManifest | null): string[] {
  const seen = new Set<string>()
  const candidates = [path.join(projectRoot, '.claude', 'skills')]
  if (manifest?.structure === 'multirepo') {
    candidates.push(path.join(projectRoot, 'apps', 'api', '.claude', 'skills'))
    candidates.push(path.join(projectRoot, 'apps', 'web', '.claude', 'skills'))
  }
  for (const dir of candidates) {
    for (const name of listSkillsIn(dir)) seen.add(name)
  }
  return Array.from(seen).sort()
}

function checkTool(name: string, cmd: string, cwd: string): ToolAvailability {
  const out = runSafe(cmd, cwd)
  if (out === null) return { name, available: false }
  return { name, available: true, version: out.split('\n')[0].trim() }
}

async function collectDelegation(projectRoot: string, manifest: SaaSFoundryManifest | null): Promise<StatusDelegation | undefined> {
  if (!manifest?.modules?.harness) return undefined
  try {
    return await loadDelegationState(projectRoot, manifest)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The kinds and tiers `modules.harness.routing` replaces. A malformed entry is skipped here: the render reports it as an issue. */
function routingOverrides(routing: RoutingOverrides | undefined): StatusRoutingOverrides {
  const kinds = isRecord(routing?.kinds) ? Object.entries(routing.kinds).flatMap(([kind, entry]) => (isRecord(entry) && typeof entry.tier === 'string' ? [{ kind, tier: entry.tier }] : [])) : []
  const tiers = isRecord(routing?.tiers)
    ? Object.entries(routing.tiers).map(([tier, candidates]) => {
        const declared: Record<string, unknown> = isRecord(candidates) ? candidates : {}
        const providers = Object.keys(declared)
        const pinned = providers.flatMap((provider) => {
          const candidate = declared[provider]
          const model = isRecord(candidate) ? candidate.model : undefined
          if (typeof model !== 'string' || !isRoutingProvider(provider) || !shipsFamilyAliases(provider) || isFamilyAlias(model)) return []
          // A cloud id of a version (`us.anthropic.claude-opus-5-5-v1:0`) is that version for the catalogue.
          const version = declaredVersionKey(model)
          const newer = newerListedVersion(version)
          const family = familyOf(version)
          return [{ provider, model, ...(newer && family ? { newer, family } : {}) }]
        })
        return { tier, providers, ...(pinned.length ? { pinned } : {}) }
      })
    : []
  return { kinds, tiers }
}

/**
 * What the recent runs of the ledger say that status shows: the agents whose runs carry no version (#1516), and the versions priced as another version
 * of their family because the price table does not list them (#1518), or left unpriced because their name is not of it. The costs are read with the prices
 * and the tier overrides **the committed working branch** declares (`pricingOf`), exactly as the report reads them, not with the manifest of this
 * worktree: two views of one ledger never price it differently. A ledger that cannot be read says nothing here: status never fails on it.
 */
async function recentLedgerFacts(
  projectRoot: string,
  dir: string,
  routing: RoutingOverrides | undefined,
  since: Date
): Promise<{ versionless: { provider: string; runs: number; unversioned: number }[]; estimated: EstimatedPrice[]; notEstimated: NotEstimatedPrice[] }> {
  try {
    const project = await readProjectRouting(projectRoot, { validate: false })
    const state = await readLedger(dir, pricingOf(project))
    return { versionless: versionlessRuns(state.runs, routing, since), estimated: estimatedPrices(state.runs, since), notEstimated: notEstimatedPrices(state.runs, since) }
  } catch {
    return { versionless: [], estimated: [], notEstimated: [] }
  }
}

async function collectRouting(
  projectRoot: string,
  manifest: SaaSFoundryManifest | null,
  declaredAgents: HarnessAgent[] | undefined,
  probe?: CaptureProbe,
  now: () => Date = () => new Date(),
  guardProbe?: GuardProbe
): Promise<StatusRouting | undefined> {
  const harness = manifest?.modules?.harness
  if (!manifest || !harness) return undefined
  try {
    const dir = await resolveLedgerDir(projectRoot)
    const local = dir ? await readLocalRouting(dir) : emptyLocalRouting()
    const since = captureErrorWindowStart(now())
    const captureErrors = dir ? await readCaptureErrors(dir, { since }) : { count: 0, since: since.toISOString() }
    const { versionless, estimated, notEstimated } = dir ? await recentLedgerFacts(projectRoot, dir, harness.routing, since) : { versionless: [], estimated: [], notEstimated: [] }
    // The effective declaration (shared and local) when the instruction files let it be read, otherwise what the manifest says.
    const tiers = await inspectTierAgents(projectRoot, manifest, declaredAgents ?? harnessAgents(harness.agents))
    return {
      gridVersion: ROUTING_GRID_VERSION,
      overrides: routingOverrides(harness.routing),
      tierAgents: tiers.tierAgents,
      ...(tiers.issue ? { tierAgentsIssue: tiers.issue } : {}),
      adjustment: harness.routing?.adjust?.enabled === false ? 'off' : 'on',
      // The move that applies, then the one in force when it lapsed: an earlier move can apply in its place
      adjustments: listLocalAdjustments(local).flatMap(({ kind, provider, adjustment }) => {
        const said = (move: typeof adjustment) => ({ kind, provider, tier: move.tier, from: move.from, action: move.action, at: move.at })
        const applied = appliedMove(local, kind, provider, harness.routing)
        return [...(applied ? [said(applied)] : []), ...(applied === adjustment ? [] : [{ ...said(adjustment), lapsed: true }])]
      }),
      holds: listLocalHolds(local).map(({ kind, provider, hold }) => ({ kind, provider, reason: hold.reason, since: hold.since })),
      // The CLI each hook reaches is compared with the version that last updated the project (#1228).
      capture: await Promise.all(harnessAgents(harness.agents).map(async (agent) => ({ agent, ...(await captureStanding(projectRoot, agent, probe, manifest.version)) }))),
      guard: await Promise.all(harnessAgents(harness.agents).map(async (agent) => ({ agent, ...(await guardStanding(projectRoot, agent, guardProbe, manifest.version)) }))),
      shellShape: recordedShellShape(manifest) ?? DEFAULT_SHELL_SHAPE,
      captureErrors,
      ...(versionless.length ? { versionless } : {}),
      ...(estimated.length ? { estimatedPrices: estimated } : {}),
      ...(notEstimated.length ? { notEstimatedPrices: notEstimated } : {})
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** The pipeline MoltenTerm declares for the project (#943), counted from its file; undefined when there is no file. */
function collectLocalCi(projectRoot: string): StatusLocalCi | undefined {
  try {
    const jobs = readMoltenCiJobs(projectRoot)
    if (jobs === undefined) return undefined
    // A pipeline with no job is not a local CI (#1155): the heavy validation falls back to the npm suite.
    return jobs.length > 0 ? { runner: 'molten', jobs: jobs.length } : { runner: 'npm', reason: 'no-ci-jobs' }
  } catch (error) {
    return { error: `.molten/project.json: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** The `security.scan` a multirepo repository's own manifest holds, read without raising: the root's declaration stands when it has none. */
function repositoryScan(projectRoot: string, dir: string): DependencyScanDeclaration | undefined {
  try {
    const child = JSON.parse(fs.readFileSync(path.join(projectRoot, dir, '.saasfoundry.json'), 'utf8')) as SaaSFoundryManifest
    return child.security?.scan
  } catch {
    return undefined
  }
}

/**
 * The dependency scan the project declares (#1386), and how each repository's `.molten/project.json` stands against it. Without a
 * declaration in the manifest, the harness's own scan stands in for it when it is installed: that is what an update would declare.
 */
export async function collectDependencyScan(projectRoot: string, manifest: SaaSFoundryManifest): Promise<StatusDependencyScan> {
  const repositories = scanRepositories(manifest)
  const multirepo = repositories.some((repository) => repository.dir !== '.')
  const installs = await Promise.all(repositories.map((repository) => harnessScanInstalled(path.join(projectRoot, repository.dir))))
  const installed = installs.some(Boolean)
  const declared = manifest.security?.scan
  const expected = declared ?? (installed ? harnessScanDeclaration() : undefined)
  const molten: StatusMoltenScan[] = []
  if (expected) {
    for (const repository of repositories) {
      const file = multirepo ? `${repository.dir}/.molten/project.json` : '.molten/project.json'
      const own = multirepo ? (repositoryScan(projectRoot, repository.dir) ?? expected) : expected
      const read = await readMoltenSecurity(path.join(projectRoot, repository.dir))
      if (read.state === 'error') molten.push({ repository: repository.dir, file, state: 'unreadable', message: read.message })
      else if (read.state !== 'present') molten.push({ repository: repository.dir, file, state: read.state })
      else {
        const parsed = parseDeclaration(read.security)
        molten.push({ repository: repository.dir, file, state: parsed.ok && sameDeclaration(parsed.declaration, own) ? 'same' : 'differs' })
      }
    }
  }
  const choice = readScanChoice(manifest)
  // Only a project that has, or gets, the harness's scan has a choice to make: for any other the scans it runs are its own business
  const found = scanChoiceApplies(manifest)
    ? [...(await detectProjectScans(projectRoot, manifest)).values()].flat().map(({ repository, source, path, check, scanner }) => ({ repository, source, path, check, scanner }))
    : []
  return { installed, ...(declared ? { declared } : {}), molten, ...(choice ? { choice } : {}), ...(found.length > 0 ? { found } : {}) }
}

/** The newest modification time under `dir`, tests excluded: what a build of the sources has to be newer than. */
function newestSourceFile(root: string, dir: string): { mtimeMs: number; file: string } | undefined {
  let newest: { mtimeMs: number; file: string } | undefined
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    const candidate = entry.isDirectory() ? newestSourceFile(root, full) : entry.isFile() ? statMtime(root, full) : undefined
    if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) newest = candidate
  }
  return newest
}

function statMtime(root: string, file: string): { mtimeMs: number; file: string } | undefined {
  try {
    return { mtimeMs: fs.statSync(file).mtimeMs, file: path.relative(root, file) }
  } catch {
    return undefined
  }
}

/**
 * The CLI that produced the report (#1103), and for the CLI's own repository how its build stands: `bin/sf.js`
 * runs `dist/`, which nothing rebuilds after a pull. Modification times, not commit times: they catch a pull, a
 * checkout and a local edit, and do not warn after a build that was committed afterwards.
 */
function collectCli(projectRoot: string, options: CollectOptions): StatusCli | undefined {
  if (options.cliVersion === undefined) return undefined
  const sourceRepository = isCliSourceRepository(projectRoot)
  let build: StatusCliBuild | undefined
  if (sourceRepository) {
    const dist = statMtime(projectRoot, path.join(projectRoot, 'dist', 'index.js'))
    const source = newestSourceFile(projectRoot, path.join(projectRoot, 'src'))
    build = { ...(dist ? { distMtimeMs: dist.mtimeMs } : {}), ...(source ? { newestSourceMtimeMs: source.mtimeMs, newestSource: source.file } : {}) }
  }
  return {
    version: options.cliVersion,
    channel: options.cliChannel ?? { channel: 'package' },
    ...(options.harnessCurrentVersion !== undefined ? { harnessCurrentVersion: options.harnessCurrentVersion } : {}),
    sourceRepository,
    ...(build ? { build } : {})
  }
}

/**
 * The npm channel of the running CLI (#1401), and, when the network may be used, the dist-tags the registry answers. A development
 * checkout follows its sources rather than a channel and is not given advice. The probe never rejects: an unreached registry is `null`.
 */
async function collectCliRelease(cli: StatusCli | undefined, options: CollectOptions): Promise<StatusCliRelease | undefined> {
  if (!cli || cli.channel.channel !== 'package') return undefined
  const channel = releaseChannelOf(cli.version)
  if (!channel) return undefined
  if (options.checkNetwork !== true) return { channel }
  const probe = options.distTagsProbe ?? (() => fetchDistTags())
  const distTags = await probe().catch(() => undefined)
  return { channel, distTags: distTags ?? null }
}

export async function collectStatus(projectRoot: string, options: CollectOptions = {}): Promise<StatusReport> {
  const manifest = await readManifest(projectRoot)
  const manifestPath = path.join(projectRoot, '.saasfoundry.json')
  const capabilities = manifest ? describeProjectCapabilities(manifest, { cliSourceRepository: isCliSourceRepository(projectRoot) }) : null

  const git = collectGit(projectRoot)
  const apps = appPaths(manifest)
  const appDirs = apps ? [apps.api, apps.web] : []
  const instructions = await collectInstructionDiagnostics(projectRoot, appDirs, findGitDir(projectRoot))
  const jiraSiteLines = manifest?.workflow?.tool === 'jira' ? findJiraSiteLines(projectRoot, appDirs) : undefined
  const jiraSiteManifests = jiraSiteLines ? findJiraSiteManifests(projectRoot, appDirs) : undefined

  const tools: ToolAvailability[] = []
  if (options.checkGh) tools.push(checkTool('gh', 'gh --version', projectRoot))

  const installedSkills = collectInstalledSkills(projectRoot, manifest)
  const personalSkills = collectPersonalSkills(projectRoot, manifest, options.userHome)
  const delegation = await collectDelegation(projectRoot, manifest)
  const routing = await collectRouting(projectRoot, manifest, instructions.agents, options.captureProbe, options.now, options.guardProbe ?? options.captureProbe)
  const localCi = collectLocalCi(projectRoot)
  const dependencyScan = manifest ? await collectDependencyScan(projectRoot, manifest).catch(() => undefined) : undefined
  // The pull request commands apply the gate wherever the code is on GitHub, whatever tool holds the tickets
  const gated = manifest !== null && pullRequestGateApplies(projectRoot, manifest.workflow?.tool)
  const localCiGate = gated ? resolveLocalCiGate(projectRoot, manifest) : undefined
  const prReadyGate = gated ? resolvePrReadyGate(projectRoot, manifest) : undefined
  const cli = collectCli(projectRoot, options)
  // Asked here and awaited at the end: the registry answers while the rest of the report is read
  const release = collectCliRelease(cli, options)
  // Bounded by itself, and it never rejects
  const jiraAnswer = collectJiraCredentials(projectRoot, manifest, { network: options.checkNetwork === true, probe: options.jiraProbe })
  // Read from the branches of the repository and, with the network, the milestones and the open pull requests; `--no-network` asks neither
  const lines = manifest && git.available ? await collectStatusLines(projectRoot, manifest, { ...options.lines, network: options.checkNetwork === true }) : undefined

  // Only asked when the project hosts a database and the network may be touched. On
  // `--no-network` the answer stays absent rather than becoming a guess.
  let database: DatabaseReachability | undefined
  const hostsDatabase = manifest?.structure !== 'cli' && manifest?.modules?.dbSetup === 'docker'
  if (hostsDatabase && options.checkNetwork === true) {
    const port = manifest?.ports?.db ?? DEFAULT_PORTS.db
    database = { port, reachable: await canConnect(port) }
  }
  const cliRelease = await release
  const jiraCredentials = await jiraAnswer

  return {
    projectRoot,
    manifest,
    manifestPath,
    git,
    tools,
    checkedNetwork: options.checkNetwork === true,
    installedSkills,
    ...(personalSkills ? { personalSkills } : {}),
    capabilities,
    instructions,
    ...(jiraSiteLines ? { jiraSiteLines } : {}),
    ...(jiraSiteManifests ? { jiraSiteManifests } : {}),
    ...(jiraCredentials ? { jiraCredentials } : {}),
    ...(delegation ? { delegation } : {}),
    ...(routing ? { routing } : {}),
    ...(localCi ? { localCi } : {}),
    ...(localCiGate ? { localCiGate } : {}),
    ...(prReadyGate ? { prReadyGate } : {}),
    ...(dependencyScan ? { dependencyScan } : {}),
    ...(cli ? { cli: { ...cli, ...(cliRelease ? { release: cliRelease } : {}) } } : {}),
    ...(lines ? { lines } : {}),
    ...(database ? { database } : {})
  }
}
