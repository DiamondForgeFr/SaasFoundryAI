import { resolve } from 'path'
import type { HarnessAgent } from './harness/agent-registry'
import type { HarnessDelegation } from './harness/delegation'
import type { HarnessGuard } from './harness/shell-guard-mode'
import type { HarnessTests } from './ci/queue-limit'
import type { RoutingOverrides } from './harness/routing-grid'
import type { SecurityConfig } from './security/scan-declaration'
import type { SrsTicketGate } from './srs/ticket-gate'

export interface DbCredentials {
  host: string
  port: string
  user: string
  password: string
  database: string
  dbType: 'postgresql' | 'sql'
}

export interface S3Credentials {
  endpoint: string
  accessKey: string
  secretKey: string
  bucket: string
  region: string
}

export interface Answers {
  profile?: 'full' | 'harness' | 'stack'
  /** Coding-agent hosts to configure in the generated harness. */
  agents?: HarnessAgent[]
  projectName: string
  projectDescription: string
  isMonorepo: boolean
  setupRepo: 'local' | 'create' | 'existing'
  gitProvider?: 'GitHub' | 'GitLab'
  mainBranch: 'main' | 'master'
  monorepoUrl?: string
  backendRepoUrl: string
  frontendRepoUrl?: string
  dbSetup: 'docker' | 'credentials' | 'manual'
  dbCredentials?: DbCredentials
  initDb: boolean
  emailService: 'none' | 'mailersend'
  mailersendApiKey?: string
  mailersendSenderEmail?: string
  mailersendSenderName?: string
  s3Setup: 'docker' | 'credentials' | 'manual'
  s3Credentials?: S3Credentials
  includeAnalytics: boolean
  includePwa: boolean
  /**
   * Language the AI writes in, collected once and applied to all three manifest
   * surfaces (`language.*`). `outputLanguageCustom` carries the free-text tag
   * when the user picks "Other"; neither is persisted as-is.
   */
  outputLanguage?: string
  outputLanguageCustom?: string
  advancedSkills?: string[]
  context7ApiKey?: string
  atlassianEmail?: string
  atlassianApiToken?: string
  atlassianSite?: string
  atlassianCloudId?: string
  notionApiToken?: string
  notionApiVersion?: string
  figmaApiToken?: string
  srsEnable?: boolean
  srsBackend?: 'notion'
  srsParentPageInput?: string
  srsIngestEnable?: boolean
  srsIngestParentInput?: string
  workflow?: WorkflowConfig
  /** Collection-only preset preselection from `--workflow <preset>`; never persisted. */
  workflowPreset?: 'saasfoundry' | 'solo'
  /** Collection-only skip from `--no-workflow` / `--workflow none`: the workflow step asks nothing; never persisted. */
  workflowDisabled?: boolean
  /** Collection-only branch choices from `--working-branch` / `--pr-target-branch`; persisted through `workflow`. */
  workflowBranches?: { workingBranch?: string; prTargetBranch?: string }
  /** Collection-only board choice from `--project-url` / `--create-board`; persisted as `workflow.projectUrl`. */
  workflowBoard?: { projectUrl?: string; create?: boolean }
  /** Collection-only flag from `--no-network`: tools-first checks degrade to presence only; never persisted. */
  toolsNoNetwork?: boolean
  aiRules?: AIRules
  /**
   * Tools-first step selections (FR-CONFIG-ENGINE-04), persisted into
   * `manifest.tools.{tracker,docs,design}`. Connection status is intentionally
   * ephemeral (shown ok/warn in-session, recomputed live by `sf status`).
   */
  toolSelections?: {
    tracker?: ToolSelection
    docs?: ToolSelection
    design?: ToolSelection[]
  }
}

export interface CreateApiAppParams {
  /** Directory that owns the generated project. Defaults to the current directory for legacy callers. */
  targetDir?: string
  /** Run npm, Prisma and Git after rendering. Defaults to true. */
  externalEffects?: boolean
  /** Resolved host ports. Absent means the defaults — see `DEFAULT_PORTS`. */
  ports?: ProjectPorts
  isMonorepo: boolean
  projectName: string
  projectDescription: string
  backendRepoUrl: string
  dbCredentials?: DbCredentials
  mainBranch: string
  emailService: 'none' | 'mailersend'
  mailersendApiKey?: string
  mailersendSenderEmail?: string
  mailersendSenderName?: string
  s3Setup: 'docker' | 'credentials' | 'manual'
  s3Credentials?: S3Credentials
  advancedSkills?: string[]
  context7ApiKey?: string
  atlassianEmail?: string
  atlassianApiToken?: string
  atlassianSite?: string
  atlassianCloudId?: string
  notionApiToken?: string
  notionApiVersion?: string
  figmaApiToken?: string
  workflow?: WorkflowConfig
  aiRules?: AIRules
}

export interface CreateWebAppParams {
  /** Directory that owns the generated project. Defaults to the current directory for legacy callers. */
  targetDir?: string
  /** Run npm and Git after rendering. Defaults to true. */
  externalEffects?: boolean
  /** Resolved host ports. Absent means the defaults — see `DEFAULT_PORTS`. */
  ports?: ProjectPorts
  isMonorepo: boolean
  projectName: string
  projectDescription: string
  frontendRepoUrl: string
  mainBranch: string
  s3Setup: 'docker' | 'credentials' | 'manual'
  includeAnalytics: boolean
  includePwa: boolean
  advancedSkills?: string[]
  context7ApiKey?: string
  atlassianEmail?: string
  atlassianApiToken?: string
  atlassianSite?: string
  atlassianCloudId?: string
  notionApiToken?: string
  notionApiVersion?: string
  figmaApiToken?: string
  workflow?: WorkflowConfig
  aiRules?: AIRules
}

export interface CreateDbAppParams {
  isMonorepo: boolean
  projectName: string
  dbCredentials?: DbCredentials
}

export interface CreateS3AppParams {
  isMonorepo: boolean
  projectName: string
  s3Credentials?: S3Credentials
}

export interface CreateMonorepoRootParams {
  /** Directory that owns the generated project. Defaults to the current directory for legacy callers. */
  targetDir?: string
  /** Run npm, Prisma and Git after rendering. Defaults to true. */
  externalEffects?: boolean
  /** Resolved host ports. Absent means the defaults — see `DEFAULT_PORTS`. */
  ports?: ProjectPorts
  projectName: string
  projectDescription: string
  monorepoUrl?: string
  mainBranch: string
  workflow?: WorkflowConfig
  aiRules?: AIRules
}

export interface CreateDevServicesParams {
  apiPath: string
  projectName: string
  dbSetup: 'docker' | 'credentials' | 'manual'
  dbCredentials?: DbCredentials
  s3Setup: 'docker' | 'credentials' | 'manual'
  s3Credentials?: S3Credentials
  /** Resolved host ports for MinIO. Absent falls back to the template's 9000/9001 (#623). */
  s3Ports?: { api?: number; console?: number }
  /**
   * The development mail catcher (Mailpit). Present whenever the email module is installed,
   * even when neither the database nor the storage is hosted in Docker (#976); absent
   * otherwise. `port` is the host port of its web inbox and HTTP API.
   */
  mailCatcher?: { port: number }
}

// Workflow Configuration Interfaces
export type GitHubProjectColor = 'GRAY' | 'YELLOW' | 'BLUE' | 'PURPLE' | 'ORANGE' | 'PINK' | 'GREEN' | 'RED'

export interface WorkflowStatus {
  name: string
  description?: string
  color?: GitHubProjectColor
}

export interface WorkflowIssueType {
  name: string
  description?: string
  color?: GitHubProjectColor
}

/** How a line is kept current on the line before it (`workflow.lines.sync`, #1432). */
export type LineSyncMode = 'rebase' | 'merge'

/** How a milestone line lands on the working branch (`workflow.lines.land`, #1432). */
export type LineLandMode = 'merge' | 'rebase'

/**
 * A work stream of `workflow.lines.streams` (#1432): `name` is the slug in the stream branch (`stream/{name}`), `label`
 * is the label its tickets carry in the ticket tool (`stream:{name}` unless chosen otherwise, #1437), `milestones` the forge
 * milestone titles the stream owns, kept as the forge spells them.
 */
export interface LineStream {
  name: string
  label: string
  milestones?: string[]
}

/**
 * The stable settings of lines (#1432): never the lines themselves. Each line branch carries its own copy of the
 * manifest, so a transient line recorded here would make the copies diverge. Every key is optional, absence means
 * the default (`src/lines/settings.ts`), so a manifest written before them keeps validating and needs no migration.
 */
export interface WorkflowLines {
  sync?: LineSyncMode
  land?: LineLandMode
  streams?: LineStream[]
}

/** When the jobs of the local CI may run elsewhere than on the computer that drives the ticket (`ci.overflow.when`, #1456): the one condition today. */
export type CiOverflowCondition = 'loaded'

/**
 * Where the jobs of the local CI go when this computer is loaded (`ci.overflow`, #1456, FR-CIP-001): `to` is `github` (the
 * repository's own runners) or, once `ci.resources` declares machines (#1415), the label of one of them. SaaSFoundry never
 * measures the load: the executor that runs the jobs decides when `when` holds.
 */
export interface CiOverflow {
  to: string
  when: CiOverflowCondition
}

/** The kinds of work a CI placement places (DS-CIP-002, #1415). */
export type CiKind = 'agentTests' | 'prReady' | 'nightly' | 'release'

/** A resource id: `github` (the repository's own runners), `local` (this computer) or the label of a machine `ci.resources.machines` declares. */
export type CiResourceId = string

/** How the placement is chosen: `fixed` is the policy of this release, `auto` is reserved for the next one and refused by the CLI. */
export type CiPolicyMode = 'fixed' | 'auto'

export interface CiPolicy {
  mode: CiPolicyMode
  /** `fixed`: the resource `sf ci policy set fixed <resource>` put every kind on. Absent: nobody chose, and the placement is the default. */
  resource?: CiResourceId
}

/** What is known about GitHub as a resource. The visibility of the repository is read from the forge, never recorded. */
export interface CiGithubResource {
  /** The GitHub plan of the repository's owner. Absent: not stated. */
  plan?: 'free' | 'pro' | 'team' | 'enterprise'
  /**
   * The project keeps the secrets of its jobs (signing certificates, keys) in GitHub's encrypted secrets, so a job that uses secrets may run on
   * GitHub's runners (#1416). Absent: false, and a job that uses secrets goes only where a resource is trusted.
   */
  trusted?: boolean
}

export type CiPlatform = 'linux' | 'macos' | 'windows'
export type CiArch = 'x64' | 'arm64'
export type CiDay = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

/**
 * A time window of a machine, in the local time of that machine (or of the commitment's `timezone`): `from` and `to` are `HH:MM`, and `to` before
 * `from` crosses midnight. **A window belongs to the day it opens** (#1420): `fri 20:00-07:00` covers Friday from 20:00 and Saturday until 07:00, so
 * Saturday 03:00 is inside it and Friday 03:00 is not. `from` is inside the window and `to` is not (`windowCovers`, `src/ci/resources.ts`).
 */
export interface CiWindow {
  days: CiDay[]
  from: string
  to: string
}

/**
 * A site that a lent machine also serves and that the CI must not slow down (#1420, DS-CIP-004): named by a label, never located. The URL or host
 * name of a site resolves to the machine, so it stays in the clone's local configuration, keyed by the same label, and never in the manifest.
 */
export interface CiProtectedSite {
  /** Which site, in the shape of a machine label (letters and digits joined by one `_` or `-`, never only digits, no dot). */
  label: string
  /** The response time, in milliseconds, past which the site is slowed down and the CI gives way. */
  maxResponseMs: number
}

/**
 * What an executor does with a job when the machine it was meant for is busy (#1423, D9): `wait` (the default) keeps the job for that machine, `next`
 * sends it to the next resource that `sf ci placement --json` lists for its kind (`kinds[].allowed`), never to another one, and says so in its journal.
 */
export type CiWhenBusy = 'wait' | 'next'

/**
 * What the owner of a machine lends to the CI (#1415, #1420). Every key is optional: absence means no limit of that kind, and a manifest that
 * holds none of the keys of #1420 (`timezone`, `maxLoadPerCore`, `protect`) or of #1423 (`whenBusy`) reads and prints as it did before them, without a
 * migration.
 */
export interface CiCommitment {
  maxCores?: number
  maxMemoryGb?: number
  maxDiskGb?: number
  /** When the CI may run on the machine. Absent: at any time. A window belongs to the day it opens (see `CiWindow`). */
  windows?: CiWindow[]
  /** The IANA time zone the windows are written in (`Europe/Paris`). Absent: the clock of the machine itself. */
  timezone?: string
  lowPriority?: boolean
  /** The one-minute load average per logical core above which no job starts. Absent: the load does not stop a job. */
  maxLoadPerCore?: number
  /** The sites the machine serves and the CI must not slow down, each with its response-time threshold. Absent: none to protect. */
  protect?: CiProtectedSite[]
  /**
   * What an executor does when the machine is busy: `wait` or `next`. Absent: `wait`. Only an executor reads it: a machine registered as a self-hosted runner
   * is queued by GitHub, which no executor reschedules, so the reader reports the key there and ignores it.
   */
  whenBusy?: CiWhenBusy
}

/**
 * A machine the developer lends to the CI, named by a label that says which one and never where it is (AC-4): the manifest holds no
 * address, host name, user, key or token. How to reach the machine stays on the developer's computer (SSH configuration, the executor).
 */
export interface CiMachine {
  label: string
  platform: CiPlatform
  arch?: CiArch
  /** Secrets (signing certificates, keys) may go to this machine. */
  trusted: boolean
  commitment?: CiCommitment
  /**
   * How the machine is driven (#1417): `executor` (the default) is a machine an executor such as MoltenTerm drives over SSH, which publishes the
   * `local-<job>` commit statuses of the jobs that ran there; `runner` is a machine registered as a self-hosted runner of the repository, whose
   * verdicts are the forge's own checks. The pull-request-ready gate reads the first as local statuses and the second as the forge's required checks.
   */
  via?: CiMachineVia
}

/** How a lent machine is driven: by an executor over SSH (`executor`, the default), or as a self-hosted runner of the repository (`runner`). */
export type CiMachineVia = 'executor' | 'runner'

export interface CiResources {
  github?: CiGithubResource
  /** This computer: whichever computer drives the ticket. Nothing about it is recorded, since it differs per developer in a team. */
  local?: Record<string, never>
  machines?: CiMachine[]
}

/**
 * The project's CI resources and where each kind of work runs on them (#1415, FR-CIP-001), with `overflow` (#1456). Optional, every key of
 * it too: absent, the placement is the one that held before it existed (`DEFAULT_CI_PLACEMENT`: the agent's tests and the
 * pull-request-ready check on this computer, the nightly and release builds on GitHub) and nothing overflows. `sf update` records that
 * default through a numbered migration (005), and the readers still accept its absence. Read with `readCiPlacement` and
 * `readCiOverflow` (`src/ci/`).
 */
export interface CiConfig {
  resources?: CiResources
  /** What a kind of work needs, so that the hard constraints can keep it where it may run (#1416). Absent: no kind needs anything. */
  needs?: Partial<Record<CiKind, CiKindNeeds>>
  policy?: CiPolicy
  /**
   * For each kind of the project's own work, the resource it runs on: the placement as resolved (a kind that a constraint moved is recorded where
   * it was moved to). It is the placement of the project's own pull requests only: a pull request from a fork of a public repository always runs on
   * GitHub-hosted runners, whatever is recorded here (the reading derives that, `forkPullRequests`, and never records it). It is authoritative only
   * while `sf ci placement` reports no issue of kind `state`: a recorded resource that a constraint now refuses stays in the manifest until
   * `sf ci policy set` records the placement again. A reader that routes work takes the resolved resources from `sf ci placement --json`.
   */
  placement?: Partial<Record<CiKind, CiResourceId>>
  overflow?: CiOverflow
}

/** What a kind of work needs of the resource it runs on (`ci.needs.<kind>`, #1416, FR-CIP-002). Every key is optional: absence means no need. */
export interface CiKindNeeds {
  /** The job uses secrets (signing certificates, keys): it runs only on a resource where they may go. */
  secrets?: boolean
  /** The job runs only on this platform. */
  platform?: CiPlatform
  /** The job runs only on this architecture. */
  arch?: CiArch
}

export interface WorkflowConfig {
  tool: 'github-projects' | 'jira' | 'notion' | 'linear' | 'none'
  projectUrl?: string
  workingBranch?: string
  prTargetBranch?: string
  releaseBranch?: string
  /**
   * How a ticket is written (#1575): an issue number (`#12`, the default) or a key with one project key per repository (`PROJ-12`). Read with
   * `readTicketKey` (`src/workflow/ticket-key.ts`), which refuses a field that does not hold rather than reading it as number style.
   */
  ticketKey?: { style: 'number' | 'key'; projectKey?: string }
  /**
   * The Jira mapping (#1577): the Jira status of each status of `statuses`, and the Jira issue type of each type of `issueTypes`. Ids decide, a name is
   * for people. Read with `readJiraMapping` (`src/workflow/jira-mapping.ts`), which refuses a block that does not hold.
   */
  jira?: {
    statuses: Record<string, { id: string; name?: string }>
    types: Record<string, { id: string }>
    subtaskType: { id: string }
  }
  /**
   * The project's lines (#1432): how a line is kept current and how a milestone lands. Read with
   * `readLineSettings` (`src/lines/settings.ts`), which applies the defaults and reports a hand-edited value it
   * cannot use.
   */
  lines?: WorkflowLines
  /**
   * The project's local CI gate (#918, #1104): the commit statuses its local CI publishes, which must be green
   * on a pull request's head before it is opened for review (`create-pr` without `--draft`), marked ready
   * (`ready-pr`) or moved to Human Testing. Written by `sf workflow set-local-ci`; this list always wins.
   * Absent, the list is derived at run time: `local-<job>` for each job of `.molten/project.json` when it
   * publishes to GitHub, otherwise the `AI testing / Local CI` status the agent publishes. An empty list is a
   * deliberate "this project has no local CI".
   */
  localCi?: { requiredStatuses: string[] }
  requireCodeReview?: boolean
  statuses?: WorkflowStatus[]
  issueTypes?: WorkflowIssueType[]
  branchNaming?: {
    feature?: string
    fix?: string
    release?: string
    /** Milestone line branch, one `{version}` (default `milestone/{version}`, #1432). */
    milestone?: string
    /** Stream line branch, one `{name}` (default `stream/{name}`, #1432). */
    stream?: string
  }
  commitFormat?: {
    pattern?: string
    requireTicket?: boolean
    types?: string[]
  }
  template?: string
  validated?: boolean
  lastValidated?: string
}

export interface AIRules {
  alwaysCreateBranchFromWorking?: boolean
  alwaysCreateTicketBeforeCode?: boolean
  autoUpdateTicketStatus?: boolean
  requireHumanCheckOnPushedBranch?: boolean
}

export interface WorkflowTemplate extends WorkflowConfig {
  name: string
  description?: string
  aiRules?: AIRules
}

export interface SrsPageRef {
  id: string
  url: string
  name: string
}

export interface PendingIngestion {
  sourceBackend: 'notion'
  sourceParent: SrsPageRef
  createdAt: string
}

export interface SrsScanConfig {
  exclude?: string[]
}

export interface SrsToolConfig {
  enabled: boolean
  backend: 'notion'
  rootPage?: SrsPageRef
  pendingIngestion?: PendingIngestion
  scan?: SrsScanConfig
  /**
   * Which tickets the board CLI creates without an SRS page (#1380): `sf srs ticket-gate`. Optional, absence means
   * bug and internal-task, so it needs no migration (see `src/srs/ticket-gate.ts`).
   */
  ticketGate?: SrsTicketGate
}

/**
 * One selected entry-point tool in the category registry. `name` is the
 * canonical catalogue id (see `src/tools/catalogue.ts`); `account` is the
 * `~/.claude/credentials/<bucket>/<account>.env` name when one was chosen.
 */
export interface ToolSelection {
  name: string
  account?: string
}

export interface ToolsConfig {
  srs?: SrsToolConfig
  // Tools-first selection registry (FR-CONFIG-ENGINE-04), grouped by category.
  // Additive and optional: a manifest written before this field omits it, and
  // readers fall back to the legacy fields (`workflow.tool` for the tracker,
  // `tools.srs.backend` for docs). No migration — see migration-framework.md
  // "When NOT to add a migration". Deep unification (folding workflow/srs into
  // these blocks) is a dedicated follow-up Epic that ships its own migration.
  tracker?: ToolSelection
  docs?: ToolSelection
  design?: ToolSelection[]
}

/** BCP-47 language tag for AI-produced artefacts — `en`, `fr`, `pt-BR`… */
export type LanguageTag = string

/**
 * Language of what the AI writes, split by surface. Every key is optional and
 * resolves to English — see `resolveOutputLanguages` in `src/language.ts`.
 *
 * The surfaces are separate because they do not always agree: a French-speaking
 * team may well want a French SRS while keeping code comments and commit
 * messages in English, because the codebase outlives the team that wrote it.
 */
export interface LanguageConfig {
  /** SRS pages — features, versions, FRs. */
  srs?: LanguageTag
  /** Ticket titles, bodies and comments on the board. */
  tickets?: LanguageTag
  /** Comments in source files, and commit messages. */
  codeComments?: LanguageTag
}

/**
 * The host ports a generated project runs on, resolved once at `sf new` (#584).
 * Every file that names a port reads it from here, so the .env, the compose, the
 * Vite server and the docs cannot drift apart.
 */
export interface ProjectPorts {
  db: number
  api: number
  web: number
  /**
   * MinIO's two published ports, present only when the project hosts its own storage.
   * Absent on `--s3-setup credentials` (the bucket is someone else's) and on manifests
   * written before #623, whose projects run on 9000/9001.
   */
  s3?: number
  s3Console?: number
  /**
   * The web inbox and HTTP API of the development mail catcher (Mailpit), present only when the
   * email module is installed (#976). Absent on manifests written before it: `sf update` chooses
   * a free port, records it here and writes it into the dev `.env` and the dev-services compose
   * (the email module migration). An additive optional field, so no manifest migration.
   */
  mail?: number
}

export type { HarnessAgent } from './harness/agent-registry'

export interface SaaSFoundryManifest {
  $schema?: string
  // Schema-shape version, monotonic integer, bumped by registered manifest migrations.
  // Treat absence as 0 (manifest predates the migration framework).
  manifestVersion?: number
  version: string
  generatedAt: string
  structure: 'monorepo' | 'multirepo' | 'cli'
  projectName: string
  /** Audit trail for a project adopted from a pre-manifest SaaSFoundry release. */
  adoption?: {
    kind: 'legacy'
    sourcePackage: string
    sourceVersion: string
    sourceIntegrity: string
    layout: 'monorepo' | 'multirepo'
    planFingerprint: string
    /** Forces one current-template comparison even when package versions match. */
    refreshPending?: boolean
  }
  /** Marks a manifest projected into one checkout of a multirepo project. */
  projection?: {
    kind: 'multirepo-child'
    rootProjectName: string
    app: 'api' | 'web'
  }
  // Git main branch chosen at `sf new` (main/master). Optional: manifests
  // written before this field exists omit it — read sites must fall back
  // (no migration; see .claude/docs/migration-framework.md "When NOT to add").
  mainBranch?: string
  // Host ports the generated project runs on, chosen at `sf new` (#584). Absent on
  // manifests written before this field existed — readers must fall back to
  // `DEFAULT_PORTS` (5435/3500/5173), which is what those projects actually run,
  // so no migration is needed (see .claude/docs/migration-framework.md,
  // "When NOT to add a migration").
  ports?: ProjectPorts
  // Every key is optional: scaffolded projects carry the five stack keys,
  // harness-only projects carry just `harness`. Scaffold-only code paths must
  // gate on `isScaffoldManifest()` (the complete technical stack signature),
  // never on the mere presence of the modules block.
  modules?: {
    // Email module — versioned shape introduced in manifestVersion 2.
    // `provider` replaces the old flat `emailService` field; `version` is
    // the per-module installed version, used by module-level migrations
    // (Epic #310 — see installers' currentVersion + migrations array).
    email?: {
      provider: 'none' | 'mailersend'
      version: number
    }
    s3Setup?: 'docker' | 'credentials' | 'manual'
    dbSetup?: 'docker' | 'credentials' | 'manual'
    includeAnalytics?: boolean
    advancedSkills?: string[]
    // AI harness deposits (skills, docs, workflow artefacts) — versioned so
    // `sf update` can refresh them and module migrations can target them.
    harness?: {
      version: number
      /**
       * Whether the complete collaboration harness is managed in this project.
       * `false` means common/core deposits only; absence is a legacy unknown.
       */
      managed?: boolean
      /** Exact shared coding-agent declaration; absence preserves legacy Claude behavior. */
      agents?: HarnessAgent[]
      /** Project overrides of the shipped routing grid (#930); absence means the shipped grid. */
      routing?: RoutingOverrides
      /**
       * The developer's consent to delegate ticket delivery to background worktree agents (#1026),
       * written only by `sf agents delegation`. Optional with "not asked yet" as its absence, so
       * manifests written before it keep validating and need no migration (see
       * .claude/docs/migration-framework.md, "When NOT to add a migration").
       */
      delegation?: HarnessDelegation
      /**
       * How the guard hook treats a shell line that is not one plain command (#1251), written only by
       * `sf agents shell-guard`. Optional with `refuse` as its absence, so an existing manifest keeps validating and
       * needs no migration (see .claude/docs/migration-framework.md, "When NOT to add a migration").
       */
      guard?: HarnessGuard
      /**
       * How many full test runs of delegated agents (`sf ci queue run`) may go at once in this clone (#1330), written only by
       * `sf ci queue limit`. Optional with one run at a time as its absence, so an existing manifest keeps validating and
       * needs no migration (see .claude/docs/migration-framework.md, "When NOT to add a migration").
       */
      tests?: HarnessTests
    }
    // PWA module — makes the generated web app installable as a desktop
    // application through the browser's own flow. Versioned shape (not the flat
    // legacy boolean like `includeAnalytics`) so module migrations can target it.
    pwa?: {
      version: number
    }
  }
  // Language of AI-produced artefacts, per surface. Optional with an English
  // default resolved at read time (`resolveOutputLanguages`), so manifests
  // written before this field keep validating and behave identically — which
  // is why it ships without a migration (see migration-framework.md,
  // "When NOT to add a migration").
  language?: LanguageConfig
  skillsAccounts?: Record<string, string>
  fileHashes?: Record<string, string>
  /** Existing user paths that matched a technical template during adoption but remain user-owned. */
  unmanagedPaths?: string[]
  workflow?: WorkflowConfig
  aiRules?: AIRules
  tools?: ToolsConfig
  /**
   * The project's dependency security scan, declared where tools read it (#1386): `scan` has the shape of MoltenTerm's `ci.security`
   * (`.molten/project.json`), and is written there too when the repository has that file. Optional, so a manifest written before it keeps
   * validating and behaves as before, which is why it ships without a migration (see migration-framework.md, "When NOT to add a migration").
   * `choice` (#1387) records whose scan the project runs, the harness's or its own, once the developer said so: absent means not asked, and the
   * harness then writes no second scan beside one it finds. It is optional for the same reason.
   */
  security?: SecurityConfig
  /**
   * The project's CI resources, the placement of each kind of work on them (#1415) and where the jobs may overflow when this computer is
   * loaded (#1456, FR-CIP-001). Optional: absent, the placement is the one that held before it existed and nothing overflows. Migration 005
   * (`declare-ci-placement`) records that default, so the developer sees it where it can be changed.
   */
  ci?: CiConfig
}

/** Modules block of a project scaffolded by `sf new` (full/stack profile) — the five stack keys are guaranteed. */
export type ScaffoldModules = Required<Pick<NonNullable<SaaSFoundryManifest['modules']>, 'email' | 's3Setup' | 'dbSetup' | 'includeAnalytics' | 'advancedSkills'>> & {
  harness?: { version: number; managed?: boolean; agents?: HarnessAgent[] }
  // Optional, not part of the guaranteed stack keys: projects scaffolded before the module
  // existed have no `pwa` entry, and `--no-pwa` projects never get one.
  pwa?: { version: number }
}

/** Manifest of a scaffolded project — see `isScaffoldManifest`. */
export interface ScaffoldManifest extends SaaSFoundryManifest {
  modules: ScaffoldModules
}

/**
 * Scaffold marker: a project generated by `sf new` (full/stack profile)
 * carries the five stack keys; a harness-only manifest carries just
 * `modules.harness`. Every scaffold-only code path (template regeneration,
 * stack-module installs, apps/* path derivation) MUST gate on this —
 * the mere presence of the `modules` block is not a scaffold signal.
 */
export function isScaffoldManifest(manifest: SaaSFoundryManifest): manifest is ScaffoldManifest {
  const modules = manifest.modules
  return (
    manifest.structure !== 'cli' &&
    modules?.email !== undefined &&
    modules.s3Setup !== undefined &&
    modules.dbSetup !== undefined &&
    modules.includeAnalytics !== undefined &&
    modules.advancedSkills !== undefined
  )
}

// JSON Schema URL stamped into .saasfoundry.json so IDEs pick up live validation.
// Points at master on the canonical repo — scaffolded projects don't ship a local
// copy of the schema; drift is prevented by a Jest guard on the source of truth.
export const manifestSchemaUrl = 'https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/saasfoundry-manifest.schema.json'

// Paths
export const blueprintsPath = resolve(__dirname, '../scaffolds/blueprints')
export const overlaysPath = resolve(__dirname, '../scaffolds/overlays')
export const skillsTemplatesPath = resolve(__dirname, '../scaffolds/skills-templates')
export const scaffoldsDocsPath = resolve(__dirname, '../scaffolds/docs')
