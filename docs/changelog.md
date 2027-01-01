# Changelog

All notable changes to SaaSFoundryAI are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.6.0] - 2026-12-31

Jira joins GitHub Projects as a board the workflow runs on. Ideas get a ticket of their own before they become a specification, releases can live on branch lines, the project declares where its CI
runs, and model routing follows the latest version of each model family.

### Added

- **Jira Cloud as the ticket tool.**
  - `sf workflow use` maps an existing Jira project, statuses and issue types included, `verify` checks the mapping, and ticket keys such as `PROJ-12` work in branches, commits and pull requests
    ([#1575](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1575), [#1576](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1576),
    [#1577](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1577)).
  - Tickets, subtasks, Epics, spikes and shared dependency blockers are created, moved and closed on Jira under the same guards as on GitHub
    ([#1578](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1578), [#1579](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1579)).
  - Releases are Jira Fix versions, and the UI mockup gate works on Jira ([#1580](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1580)).
  - `sf workflow use --create-project` creates and sets up a Jira project. Only a person on a terminal can start it ([#1581](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1581)).
  - An optional GitHub workflow moves the Jira ticket when its pull request is reviewed and merged. The installer asks first and says what the token in the repository secrets exposes
    ([#1582](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1582)). It is tested against a stub of Jira; no real pull request has gone through it yet.
- **Spikes.** An idea opens a spike that records its brainstorm. The spike then becomes a specification, is answered, parked or dropped, and can be found and revived later. `sf update` brings spikes
  to existing projects, and an existing ticket can be turned into a spike ([#1528](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1528),
  [#1529](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1529), [#1530](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1530),
  [#1531](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1531), [#1532](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1532),
  [#1533](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1533), [#1588](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1588)).
- **Branch lines.** Release, milestone and stream lines: branches that outlive a ticket. Tickets branch from and return to their line, `sf workflow line` creates, updates, moves and lands them, and a
  line tied to a milestone is not frozen or released while that milestone has open tickets ([#1431](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1431)).
  - The line settings live in the manifest, and the lines and their release order are read from the branches and the milestones ([#1432](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1432),
    [#1433](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1433)).
  - The branch base, the pull request target, the review sync and Done follow the line of the ticket ([#1434](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1434),
    [#1435](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1435)).
  - The milestone gate, and the commands that create, sync, move a ticket between and land lines ([#1436](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1436),
    [#1437](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1437), [#1438](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1438),
    [#1439](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1439), [#1440](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1440)).
  - Work is recognised by its content, so a rebased branch is still known as delivered, and `sf status` shows where each line stands
    ([#1441](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1441), [#1442](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1442)).
- **CI placement.** The project declares where its CI runs, its hard constraints and the machines lent to it. The pull-request-ready gate and the generated CI files follow the declaration, and
  `sf ci guide` leads the setup ([#1414](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1414), [#1453](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1453)).
  - `sf ci placement` records the policy, held within the hard constraints, and `ci.overflow` says where jobs may go when this computer is loaded
    ([#1415](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1415), [#1416](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1416),
    [#1456](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1456)).
  - The pull-request-ready gate, the AI testing steps and the GitHub workflow of `sf ci generate` come from the placement ([#1417](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1417),
    [#1418](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1418), [#1419](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1419)).
  - `sf ci machine` analyses a lent machine with its owner's consent, records what it commits to, and removes it. Its limits are checked before the heavy jobs, and `sf ci report` gives the hours it
    ran each month ([#1420](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1420), [#1421](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1421),
    [#1423](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1423), [#1424](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1424)).
  - The guide leads from no placement to a running one, in conversation with the agent ([#1425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1425)).
- **Shared blockers.** When the dependency scan blocks several pull requests, `sf security ticket` finds or creates one ticket for the advisory, its fix is delegated at once, and the blocked pull
  requests are re-evaluated after the merge ([#1521](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1521)).
  - A failing scan is classified as the pull request's own, shared or split, and a shared one gets a single ticket ([#1522](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1522),
    [#1523](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1523)).
  - The agent says which pull requests the fix unblocks, then checks it after the merge ([#1524](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1524),
    [#1525](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1525)).
  - The fix bumps the dependency first; an applicability review is recorded when no fixed version exists ([#1526](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1526)).
- Delegated agents queue their full test runs with `sf ci queue run`, so one runs at a time, and the guard hook refuses a full run outside the queue
  ([#1330](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1330), [#1471](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1471)).
- The guard hook refuses a delegated agent's force push that rewrites a line ([#1473](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1473)).
- A replay bench for contributors measures the models on fixed tickets, to support the routing grid ([#934](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/934)).
- `sf srs apply-update` changes the UR, DS and TC references of an FR, and `sf srs resync-story` updates the Story of an amended FR
  ([#1056](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1056), [#1057](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1057)).
- Release candidates are published to npm under the `next` tag ([#1401](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1401)).
- `sf agents kimi-pool install` declares the Kimi Code model aliases of the tier agents ([#1331](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1331)).

### Changed

- **Model routing follows the latest version of each Claude family** instead of a pinned one. The ledger and its statistics record the version that ran, and a version with no known price gets an
  estimate that says so ([#1515](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1515), [#1516](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1516),
  [#1517](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1517), [#1518](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1518)).
- **New routing grid for Claude Code:** Opus plans, fixes, reviews, and builds features and tests, Sonnet makes the small edits, and Haiku explores and writes prose. The price table lists Claude Opus
  5.6 and Sonnet 5.6 ([#1519](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1519), [#1520](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1520)).
- A delegated agent stops its own background work before it hands back its verdict ([#1449](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1449)).
- Board adapters declare what they can do, and no guard is skipped because an adapter lacks a command ([#1503](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1503),
  [#1513](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1513), [#1543](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1543)).
- Agent worktrees clone the installed dependencies where the file system allows it, instead of a full `npm ci` ([#1454](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1454)).

### Fixed

- **Security:** new projects and the CLI's development tools use the patched `js-yaml` releases, against a memory exhaustion (GHSA-2xrw-5p2q-h55j,
  [#1646](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1646)).
- **Security:** generated APIs use `mysql2` 3.25.0 under Prisma, against an SQL injection (GHSA-f763-mv98-7rv9, [#1491](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1491)).
- The release gate refuses when the ticket tool cannot be read; it used to pass ([#1619](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1619)).
- The mockup guard refuses the move to the review when the labels of the ticket cannot be read ([#1633](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1633)).
- The mapping of a French Jira site proposes "Tâche" for tasks, and says what each type is for ([#1632](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1632)).
- The guard hook reads commands split by quotes ([#1478](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1478)), and `sf agents refresh` replaces the old hook instead of adding a second one
  ([#1486](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1486)).
- `update-status` accepts a ticket with several open pull requests ([#1403](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1403)).
- The `CI / Required gate` retries a transient GitHub API error ([#1404](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1404)).
- Generated monorepos ship a lockfile ([#1405](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1405)).
- The "Sync PR review status" workflow starts again ([#1409](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1409)).
- Drafting tickets and internal tasks no longer need `--bypass-srs` ([#1455](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1455)), and an `srs:update` ticket can amend existing FR pages
  ([#1445](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1445)).
- `sf ci` names the keys of the manifest it does not know ([#1479](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1479)).
- The Atlassian skill shows a placeholder site in its URL examples ([#1584](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1584)).

## [1.5.0] - 2026-12-08

Every project now gets a dependency security scan: it checks the dependencies against a policy the project owns, runs in CI, and writes a report that tools and pipelines can read. A project that
already runs a scanner keeps one scan, and the developer chooses which.

### Added

- The harness installs a dependency scan, its policy file `security/dependencies.json`, which the project owns and edits, and a Dependency security workflow that runs it in CI. A finding fails the
  check only when the policy blocks it, and a scan that cannot give a verdict fails it too ([#1384](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1384)).
- The scan writes its report as machine-readable files, CI uploads them as an artifact, and the report format and its schema are documented in English and French
  ([#1385](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1385)).
- The scan is declared in the manifest (`security.scan`) and in `.molten/project.json` (`ci.security`), where other tools read it. `sf security declare` records it and `sf security status` shows it
  ([#1386](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1386)).
- One scan per project: when a project already runs a scanner in CI, `sf update` asks once whether to keep it or replace it with the harness scan, and records the answer.
  `sf security scan keep|replace|status|clear` changes it later, nothing is installed or removed without that choice, and `sf status` shows it
  ([#1387](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1387)).

### Fixed

- Generated projects pass their production audit again, without the cross-spawn advisory ([#1377](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1377)).
- The SRS ticket gate asks for an SRS source on feature tickets only: bugs and internal tasks no longer need `--bypass-srs` ([#1380](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1380)).
- `.claude/settings.json` keeps its SRS `UserPromptSubmit` hook through a local CI run ([#1382](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1382)).
- `sf status` and `sf workflow show` warn when the local CI pipeline runs a job whose `local-<job>` status the recorded gate list leaves out
  ([#1388](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1388)).
- `workflow-cli.sh` and `github-projects-cli.sh` print colours only on a terminal and respect `NO_COLOR` ([#1346](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1346)).

## [1.4.0] - 2026-11-30

Generated projects can finish signup and invitations locally: the email module now ships a development mail catcher, so these flows no longer need live MailerSend. The shipped skills and the generated
AGENTS.md files are much shorter, so agents read less for the same workflow.

### Added

- The email module includes a development mail catcher that receives every email the app sends locally, and `sf new` starts it. The setup is documented in English and French
  ([#976](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/976)).
- `sf new --agents` suggests the registered agent id when a name is close to one, such as `kimi-code` ([#1301](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1301)).
- `github-projects-cli.sh` answers `help`, `--help` and `-h` ([#1316](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1316)).

### Changed

- The workflow, SRS, GitHub Projects, integration-rules and SaaSFoundry tool skills are rewritten to one shorter writing standard ([#1097](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1097),
  [#1098](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1098), [#1099](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1099),
  [#1100](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1100)).
- The generated AGENTS.md region and the api, web and monorepo root AGENTS.md files no longer repeat rules the skills carry. `sf update` drops the retired sections when it migrates a CLAUDE.md
  ([#1101](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1101), [#1342](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1342)).
- Release candidate branches and release pull requests are tied to their release ticket, and the master sync-back skips the review sync
  ([#1347](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1347)).
- A new worktree is installed before its first commit: the generated instructions say so, and the git hooks stop with that instruction when the dependencies are missing
  ([#1368](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1368)).
- No lead agent switches the shared primary checkout: Kimi Code leads open their own worktrees, like Codex ([#1332](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1332)).

### Fixed

#### CLI and workflow

- A release ticket reaches Done once its RC branch is merged and deleted ([#1321](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1321)).
- `ai-status` and the local CI gate find a stacked pull request, whatever branch it targets ([#1280](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1280)).
- The pushed-commits guard finds the ticket's worktree when it runs from a checkout on another ticket's branch ([#1345](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1345)).
- `sf update --dry-run` lists every file the update writes, including AGENTS.md, `.agents/skills`, `.codex/hooks.json` and the tier agents
  ([#1315](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1315)).
- An older CLI skips the local routing entries it does not know instead of rejecting the whole cache ([#1309](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1309)).
- `sf workflow show` no longer prints an empty AI Development Rules heading ([#1296](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1296)).
- `sf srs next-ids` reads every page of a feature, and `sf srs spawn` matches a Story to its requirement by title, not by the ids its body cites
  ([#991](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/991), [#1117](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1117)).
- The integration-rules topology sample shows the current workflow line ([#1297](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1297)).

#### Generated projects

- Displayed form validation errors follow the current language, and the suggested account name uses it ([#983](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/983),
  [#1081](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1081)).
- Git hooks run under the Node version `.nvmrc` names, and stop with a clear message when no matching Node is installed ([#1317](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1317)).
- The monorepo API build reruns when the Nest configuration, the Prisma configuration or the schema changes ([#1294](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1294)).
- The glow-card halo is sized from the card instead of a 99999px layer, which made Safari's engine grow to about 9 GiB of memory ([#1367](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1367)).

## [1.3.0] - 2026-11-23

Kimi Code now works as a coding agent next to Claude Code and Codex, with its own routing and tier agents. The guard refuses shell lines it cannot check (substitutions, loops, chains, interpreter
heredocs) and says how to split them, and a UI ticket cannot reach the developer's review until its mockup is validated.

### Added

#### Coding agents

- Each coding-agent profile declares its capabilities (routing, tier agents, hooks, worktrees) and the reason for each one it lacks. The routing providers, their efforts, the tier-agent formats and
  the `sf status` wording are derived from it, and Claude Code and Codex output is unchanged ([#1285](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1285)).
- Kimi Code (`kimi`) is routed on every task kind, provisionally until it is measured, and its delegations are recorded in the ledger. `sf status` says which of its capabilities are unavailable and
  why ([#1286](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1286)).
- `sf agents refresh` writes Kimi Code tier agents under `.kimi-code/agents/`, and each Kimi route names the model alias to pass. sf prints the alias configuration to paste and never writes
  `~/.kimi-code` ([#1287](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1287)).

#### Workflow

- A ticket can be marked as a UI change (`--ui`, `set-ui`, `clear-ui`). `record-ui-validation` records the validated mockup, or that the developer supplied the visuals, and `update-status` refuses a
  UI ticket without it on its way to the developer's review. `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD` is the developer's escape hatch
  ([#1305](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1305)).
- Every coding agent gets the same guidance on a UI ticket: load the host's design skills, follow the shipped UI checklist, show a self-contained HTML mockup before the visual work, and hold the
  visual part of a delegated ticket until the developer's OK ([#1306](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1306)).
- The guard refuses a shell line that is not one plain command and names the split to make. `sf agents shell-guard <refuse|warn|off|status>` records the mode, `sf status` shows it and `sf update`
  points it out ([#1251](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1251), [#1253](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1253),
  [#1254](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1254), [#1255](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1255),
  [#1256](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1256)).
- The git hooks refuse placeholder tickets (`#TBD`) and branches with no ticket number, so an agent cannot deliver work outside the workflow
  ([#1232](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1232)).

### Changed

- `sf status` names the workflow preset and the CLI the guard and capture hooks reach, and flags one too old to run them. `sf workflow show` lists the statuses by name
  ([#1228](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1228), [#1249](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1249)).
- `sf new` makes one first commit that holds the harness and the manifest ([#969](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/969)).
- When `sf update` moves the Prisma pin or the API client codegen, it regenerates the committed clients; when it changes pinned versions on an existing lockfile, it offers to resolve the lockfile
  again ([#1246](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1246), [#1264](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1264),
  [#1229](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1229)).
- `sf workflow use` retires the previous preset's workflow files and baselines and keeps every declared workflow field ([#1248](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1248),
  [#1233](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1233)).
- In generated applications, inviting an already active user and deleting a role still assigned are refused with a 409 that says why
  ([#988](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/988), [#1221](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1221)).

### Security

- The generated API forces `effect` 3.22.1 under `@prisma/config`, which clears the production audit (GHSA-7589-6fvf-x4pw) ([#1299](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1299)).

### Fixed

#### CLI and workflow

- `sf update` runs on a harness whose `projectName` has uppercase letters ([#966](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/966)).
- `sf feedback bug --auto-repro` attaches a bounded, redacted manifest excerpt instead of exceeding GitHub's issue body limit on full projects
  ([#972](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/972)).
- `sf srs spawn` re-runs plan only the new Stories, and an existing Epic keeps its milestone ([#986](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/986),
  [#1119](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1119)).
- The PR-comments skill lists review threads with real `gh` commands, then replies and resolves them ([#1005](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1005)).
- The tool-saasfoundry skill's `sf new` flag table matches the real command ([#968](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/968)).
- A delegate that ends its turn while its own background work runs is recorded as interim, not as a failure, and the ledger keeps every concurrent line
  ([#1241](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1241), [#1240](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1240)).

#### Generated projects

- Generated git hooks work under `sh` (dash) and on a detached HEAD ([#1238](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1238),
  [#1227](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1227)).
- Generated CI builds the web app before its end-to-end tests and passes from the first commit ([#979](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/979)).
- The web build hashes every file it reads, so a cached build is never stale ([#1262](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1262)).
- The web dev server imports the named exports of shared-config ([#981](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/981)).
- Account admins can create entity-type roles and extend an assigned one up to what its entity type allows; pending invitations count as places where a role is used
  ([#1230](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1230), [#1245](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1245),
  [#1222](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1222)).
- The e2e test user no longer grants permissions to the shared system roles ([#987](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/987)).

#### Documentation

- The docs appearance switch knob is square like its track ([#1226](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1226)).

## [1.2.0] - 2026-11-12

A reliability and security release. Generated applications enforce access more strictly: a deactivated user loses API access at once, and a role only grants rights where it is scoped. The workflow now
enforces what it used to only ask for: pushed commits before AI Testing, green local CI before Human Testing, and no escape hatch applied by an agent to itself.

### Added

#### CLI and workflow

- `sf workflow set-local-ci` records the local CI statuses that must be green on a pull request's head, and `workflow-cli.sh local-ci-gate` checks them. When no list is recorded, the gate derives it
  from `.molten/project.json`, and an empty list means the project has no local CI ([#1104](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1104),
  [#1172](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1172), [#1175](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1175)).
- `update-status` refuses AI Testing until the ticket's work is committed and pushed, and Human Testing until the required local CI statuses are green on the pull request's head
  ([#1173](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1173), [#1174](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1174),
  [#1176](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1176)).
- `sf agents guard --host <claude-code|codex>` is a hook that refuses an agent call applying an escape hatch to itself (`SF_WORKFLOW_BYPASS_*`, `--skip-local-ci`, `nature:` labels) or running
  `ready-pr` from a delegated worktree. `sf update` installs it for Claude Code and Codex ([#1106](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1106),
  [#1212](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1212), [#1213](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1213),
  [#1215](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1215)).
- One pull request can resolve several tickets: the guards and `sync-pr-review` handle every ticket it closes, and a pull request marked "Part of #N" stays green without moving that ticket
  ([#964](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/964), [#1093](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1093),
  [#1065](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1065)).

#### Status and delegation measurement

- `sf status` names the CLI that produced the report and warns when it is older than the project's harness. The session-start hook runs the project's own CLI and keeps its output factual
  ([#1103](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1103), [#1145](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1145),
  [#1146](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1146), [#1147](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1147),
  [#1148](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1148)).
- `sf status` reports personal skills that shadow a project skill, and `sf skill install` installs into the project by default in a managed project
  ([#1107](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1107)).
- Delegation capture failures go to an error log that `sf status` and `sf agents routing report` show. A delegate that omits its `SF-DELEGATION` line is asked for it once, and
  `sf agents route --record` records the ticket's complexity and nature ([#1105](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1105),
  [#1159](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1159), [#1160](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1160),
  [#1161](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1161), [#1162](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1162),
  [#1163](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1163)).

#### Harness and agent instructions

- Delegated agents run only the affected tests while they work, and the full suites once, at AI Testing ([#1157](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1157)).

### Changed

- Guard refusals of the workflow and board scripts say that the decision belongs to the developer, and the escape-hatch catalogue says who may apply each hatch
  ([#1211](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1211), [#1214](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1214)).
- The generated stack is refreshed within its current majors: shared lint, format and build tooling, the API runtime and test tooling, the web runtime, the storage module pins, Radix UI, lucide-react,
  react-hook-form, React 19.3, orval (with the committed API client regenerated) and Playwright 1.64 ([#1110](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1110),
  [#1189](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1189) to [#1196](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1196)).

### Security

Behaviour change for existing generated projects: after `sf update`, access that only worked through these defects is refused. Check role assignments before you update.

- A role assigned on an entity no longer counts on account-level routes, so an entity admin no longer passes account admin checks. Entity routes and invitations are authorized against their target
  ([#1072](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1072), [#1133](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1133) to
  [#1137](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1137)).
- Only the platform can change a system role. Changing a custom role requires role-management authority wherever the role is assigned
  ([#1129](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1129)).
- The access and refresh tokens of a deactivated user are refused, and deactivation ends the user's sessions ([#1140](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1140)).
- Dependency advisories are patched in the CLI (including a critical handlebars pair, and the unused `simple-git` is dropped) and in the generated API and web (js-yaml through swagger, fast-uri,
  handlebars, Vite 8.3.5, source-map-js) ([#1108](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1108), [#1109](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1109),
  [#1130](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1130), [#1131](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1131),
  [#1132](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1132), [#1203](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1203)).

### Fixed

#### CLI and workflow

- `update-status` can move a parent Epic on a board without a Ready status ([#965](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/965)).
- `sf new --profile full` creates the workflow labels, so the first `create-ticket --complexity` works ([#973](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/973)).
- Stories spawned onto the board get a status ([#1118](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1118)).
- The delegation consent message no longer suggests a direct commit on a protected working branch ([#1124](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1124)).
- `ready-pr` and `draft-pr` work from the main checkout ([#1125](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1125)).
- `sf update` keeps the project's email sender in `deployment-api.yml` ([#1151](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1151)).
- The `AGENTS.md` migration rewrites the references to the `CLAUDE.md` files it removes, and migrated monorepos stay within Codex's 32 KiB instruction limit
  ([#1152](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1152), [#1154](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1154)).
- AI Testing no longer treats a MoltenTerm pipeline with no job as the declared local CI ([#1155](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1155)).

#### Generated projects

- `npm run services:up` works on a fresh project: the external Docker network is created ([#978](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/978)).
- The pre-commit impact validation uses each workspace's own TypeScript and no longer inherits the hook variables that broke its temporary worktree
  ([#1027](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1027), [#1153](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1153)).
- The UI primitives' classes are generated in worktrees ([#1048](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1048)).
- Lint ignores test outputs and no longer hangs after an E2E run ([#1092](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1092)).
- The entity invite dialog closes after submit ([#1200](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1200)).

#### Tooling

- The local CI is hermetic: tests no longer read the global `sf`, and the format check skips `.tmp/` ([#1128](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1128)).
- Unit and integration specs hold under machine load, the Docker lifecycle lane retries transient npm registry errors, and the previous-release lifecycle spec passes again
  ([#1171](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1171), [#1205](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1205),
  [#1198](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1198), [#1080](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1080)).

## [1.1.0] - 2026-11-01

A feature release. Delegated ticket delivery is now routed by task kind, the agent instructions move to `AGENTS.md`, and an existing functional requirement can be changed in place. It also fixes the
spawn, pull request and workflow problems that real runs hit.

### Added

#### CLI

- `sf agents route --task <kind>` names the tier agent for a task kind (exploration, prose, scoped edit, bug fix, review, multi-file feature, tests, planning, terminal CI). The allocation grid ships
  with its evidence, and `modules.harness.routing` in the manifest can override it ([#930](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/930),
  [#1006](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1006), [#1007](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1007),
  [#1008](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1008)).
- Each declared coding agent receives one tier agent per routing tier (`sf-light`, `sf-edit`, `sf-build`, `sf-fix`, `sf-plan`, `sf-terminal`), with its own model and effort
  ([#929](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/929), [#1012](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1012),
  [#1013](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1013)). Each tier agent also lists the task kinds it does not serve, and a routing override naming an effort the host cannot express is
  refused instead of silently running at another effort ([#1011](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1011)).
- `sf agents delegation status|allow|decline` records whether background agents may build tickets, one worktree each. A clone can override the shared answer locally, and `sf status` shows the
  effective value ([#1041](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1041), [#1026](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1026)).
- Routed delegations are measured. `sf agents outcome record` and `sf agents outcome mark <ticket> rework|human-defect` keep a ledger of cost and verdict, and
  `sf agents routing adjust|promote|report|reset` moves a task kind between tiers within declared bounds, shows what changed and undoes it
  ([#1035](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1035), [#1050](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1050),
  [#1051](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1051), [#1052](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1052),
  [#1053](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1053), [#1067](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1067)).
- `sf status` reports the grid version, the overrides, the tier agents, the delegation consent and the routing state ([#933](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/933),
  [#1053](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1053)).
- `sf srs apply-update` accepts `update-fr`, which changes an existing functional requirement in place where it is listed. `--dry-run` prints the old-to-new plan and writes nothing
  ([#945](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/945), [#1058](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1058),
  [#1059](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1059)). When a conversation revises an existing requirement, the SRS evaluation rules now propose an `update-fr` patch instead of
  appending a new design item ([#1061](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1061)).
- `unlink-subtask` is available in the GitHub Projects CLI and the workflow CLI ([#1039](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1039)).
- AI Testing runs the project's declared local pipeline: `molten ci run` when the project declares it, the npm suite otherwise. `sf status` shows a `local-ci:` line
  ([#943](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/943)).

#### Harness and agent instructions

- `AGENTS.md` is the authoritative instruction file. A project still driven by `CLAUDE.md` is migrated to it, and the harness diagnostics report instruction shadowing, the Claude Code version and the
  Codex instruction size limit ([#936](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/936), [#937](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/937),
  [#938](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/938), [#939](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/939)).
- Skills are projected where each host looks for them. The registry records each host's skill directories, shared skills are copied only for hosts that read `.agents/skills`, and the copies keep the
  skill's code byte for byte ([#940](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/940), [#999](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/999),
  [#1000](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1000), [#1001](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1001)).
- The generated instructions have the session orchestrate delegated delivery. The conversation stays with the developer and hands each ticket to a background agent in its own worktree, on the tier its
  task kind names ([#1022](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1022), [#1042](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1042),
  [#1043](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1043)).
- `sf-workflow` names the task kinds and the rule for splitting a ticket between agents ([#1023](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1023)).

#### Workflow

- The AI Testing report uses the `## Test plan` and `## Test report` headings ([#1017](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1017)).
- The workflow escape hatches are catalogued in one reference, and the complexity profile schema is documented ([#261](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/261),
  [#260](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/260)).

### Changed

- `sf update` brings the delegation capture hooks and permissions into `.claude/settings.json` and keeps them current on every update. Instruction bridges left by 1.0.0 and 1.0.1 are recognised
  ([#935](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/935)).
- The README and the documentation home page describe routed delegation, and a new "Routed delegation" guide page (EN and FR) explains the grid, the tier agents, the consent, the measurement and the
  adjustment ([#1086](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1086)).

### Fixed

#### CLI and workflow

- `create-pr` and `ready-pr` accept a ticket worked from a host-named worktree branch, such as a Claude Code agent worktree ([#1036](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1036)).
- `pr-review-sync` no longer fails red on branches that name no ticket, such as release sync-back and `rc-*` branches ([#1016](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1016)). An early
  "Ready for review" click is reported as a notice, not a failing check ([#1003](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1003)).
- `github-projects-cli.sh list` returns every item of a board over 200 items, and its status filter sees all of them ([#1082](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1082)).
- Workflow scripts read the complexity profiles block by block and trace every escape hatch they use ([#961](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/961)).

#### SRS: `sf srs spawn`

- Spawn no longer recreates Stories already spawned under the Epic, and its dry-run shows them ([#1037](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1037),
  [#1038](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1038)).
- Tickets closed as not planned are ignored when a functional requirement is matched to its ticket ([#1046](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1046)).
- `--version` accepts a Notion page id written without dashes ([#927](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/927)).
- The per-requirement searches are batched, and the run waits out GitHub's search rate limit instead of failing on large versions ([#952](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/952)).

#### Generated projects

- Generated projects pass the production audit again: zod 4.6.7 (GHSA-mrhx-c7xc-m3w5) and, in the multirepo api lockfile, body-parser 2.4.0 (GHSA-27r3-jxmh-p828), and multer 2.5.0
  (GHSA-q7qp-rjg7-q26m) ([#1084](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1084), [#1088](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1088)).

#### Tooling

- The local CI passes from a path containing a space, keeps `dist/` whole during a build and keeps the lifecycle database alive through its startup probes
  ([#1082](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1082)).
- Re-running failed CI jobs keeps the lifecycle image artifact, and the profile transition spec gets a time budget on a loaded machine
  ([#891](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/891), [#892](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/892)).

## [1.0.1] - 2026-10-09

A maintenance release. It fixes what real projects hit after 1.0.0: `sf update` on customized projects, non-interactive harness setup, the SRS writer and spawner, workflow guards, and generated
Docker, CI and deployment files.

### Added

#### CLI

- `sf new` and `sf workflow use` accept `--project-url <url>` to attach an existing GitHub Projects board and `--create-board` to create one under the owner of the repository remote, without a prompt.
  A workflow left without a board is reported with the exact command to fix it ([#821](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/821)).
- `sf new` accepts `--working-branch` and `--pr-target-branch` (default `develop`), `sf workflow` gains `set-pr-target-branch`, and the setup reports the working branch it created, or the next step
  when the branch does not exist yet ([#822](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/822)).
- The Notion token for non-interactive setup can come from the `NOTION_API_TOKEN` environment variable or a saved `sf tools` account, so the secret no longer has to appear on the command line
  ([#823](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/823)).
- `sf --version` and `sf update` say when `sf` runs from a development checkout, and `sf update --dry-run --json` reports its `cliChannel`, so two machines no longer plan different updates without any
  hint why ([#859](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/859)).

#### Workflow

- `workflow-cli.sh bootstrap <ticket>` takes an empty repository through its first ticket: it makes the root commit on the main branch, creates the working branch, records the exception on the ticket
  and moves it to Done, with no bypass variable ([#833](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/833)).
- `github-projects-cli.sh create-ticket <story|task|issue> <title>` creates a top-level ticket on the board in Backlog, with its type, complexity, nature and milestone
  ([#832](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/832)).
- Local CI gate: a project declares the commit statuses its local CI publishes in `workflow.localCi.requiredStatuses`. `create-pr` (without `--draft`) and `ready-pr` refuse a head commit on which one
  is missing or red, and `--skip-local-ci "<reason>"` is the recorded escape hatch ([#918](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/918)).
- `workflow-cli.sh ai-status <ticket> <step> <pending|success|failure> "<description>"` shows the progress of AI Testing on the ticket's pull request, as a commit status and a single progress comment
  ([#883](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/883)).
- The milestone engine proposes a release made of several Epics as one `epic-union` candidate, united only through links the board can verify, with the evidence kept per Epic
  ([#561](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/561)).

#### SRS

- `sf srs next-ids --feature <page-url-or-id>` prints the next version number and the free requirement ids of a feature ([#919](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/919)).
- `sf srs apply-update` supports `add-nfr` ([#917](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/917)).
- `sf srs validate --spec <file>` checks a spec offline, before any page is written ([#877](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/877)).
- A functional requirement may state its `complexity`, and `sf srs spawn --complexity <level>` labels the Stories whose requirement states none
  ([#901](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/901)).

#### Skills and harness

- `sf new` and `sf update` add a `permissions.allow` list for the harness's own read-only commands to `.claude/settings.json`, so workflow steps stop asking for permission. The generated instructions
  also tell agents to edit files with the native file tools rather than interpreter heredocs ([#947](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/947)).

### Fixed

#### CLI: `sf new` and board creation

- `sf new --workflow <unknown>` is refused before any question and lists the valid presets, instead of dropping the value silently ([#895](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/895)).
- `--no-workflow` and `--workflow none` now skip the workflow step of an interactive `sf new` ([#896](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/896)).
- An interactive `sf new` takes `--tracker`, `--docs` and `--design` as answers, `none` included, and no longer asks the question again
  ([#914](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/914)).
- A project name containing a quote no longer breaks GitHub Project creation ([#897](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/897)).
- A machine without `gh` is told to install it, not to run `gh auth login` ([#898](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/898)).
- Boards auto-created on a personal account now get their Board view instead of ending with "Could not add the Board view" ([#913](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/913)).
- The documentation summary of `sf new` no longer prints a bullet with an empty label ([#890](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/890)).
- `sf srs spawn --version` is handed to the spawner; before, the global `--version` flag swallowed it, printed the CLI version and exited 0 without spawning
  ([#834](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/834)).
- `sf status` names the branch of a repository without commits (`main (no commits yet)`) instead of "detached" or "Branch unknown" ([#825](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/825)).
- `sf workflow validate` runs the manifest check directly and names a remedy for each issue, instead of reporting a validator skill that no version ships
  ([#824](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/824)).
- The harness guides name the real prerequisites: Node 22 and npm 10 for the CLI, Node 24 and npm 11 for the generated stack ([#826](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/826)).

#### CLI: `sf update`

- An update that ends with conflicts now reaches the new version: merging or discarding the `.saasfoundry.new` sidecars is the whole resolution, and the next run reports nothing, instead of
  conflicting again on every kept local edit ([#856](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/856)).
- Customizations are no longer overwritten by the next update: baselines are recorded from what the CLI generated, not from a sweep of the project's own files, so project sources no longer become
  tracked templates ([#879](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/879)).
- Generated code (orval clients, `openapi.json`, generated Prisma models) is no longer tracked as a template, so it stops conflicting on every update and is no longer deleted
  ([#874](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/874)).
- `sf update` no longer deletes the `sf-srs` skill scripts of a full-stack project with SRS ([#857](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/857)).
- Template files the new CLI no longer generates are removed again when still unmodified, and are listed in the plan, the dry-run report and the summary; a modified file is never removed
  ([#865](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/865)). An obsolete file that is kept stays tracked, so enabling the module that generates it again no longer stops on it
  ([#882](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/882)).
- The manifest migration rewrites `feature/{name}` and `fix/{name}` branch patterns so they name the ticket, which fixes In Review and Done being refused on migrated projects; the guards now say when
  no configured pattern can identify a ticket ([#864](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/864)).
- The published npm package now ships the three `.gitignore` templates, so `sf new` no longer generates a project without a `.gitignore` and `sf update` no longer deletes one
  ([#875](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/875)).
- Regenerated `package.json` files keep their description and no longer point at the CLI's repository ([#858](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/858)).
- A monorepo no longer keeps a second `.claude/` in each app with a duplicate `SessionStart` hook; the harness migration removes the copy when it is unmodified and reports any file you edited
  ([#425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/425)).

#### Workflow: guards, pull requests, milestones

- The complexity guard accepts an `srs:drafting`, `srs:update` or `srs:new` label, so SRS drafting tickets can enter In progress without an arbitrary complexity label
  ([#851](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/851)), and it no longer blocks status updates on Epics ([#839](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/839)).
- The Epic roll-up follows the statuses of the project's workflow, so a Solo Epic moves straight to In progress instead of failing on a Ready status it does not have
  ([#838](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/838)).
- Moving a ticket to Done closes its GitHub issue when the board's automation has not, and fails naming the issue if it stays open; this covers drafting tickets closed by `transition-drafting done`
  ([#920](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/920)).
- Workflow scripts pin `gh` to the `origin` repository, so an `upstream` remote in a fork no longer retargets ticket and pull request commands to the original project; `sf status` reports when a bare
  `gh` call would miss `origin` ([#840](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/840)).
- In the Solo workflow, merging a pull request into the working branch now moves its ticket to Done and closes the issue, as the In Review banner promises
  ([#845](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/845)).
- `pr-review-sync` also reacts to pull requests opened ready for review, so `create-pr` without `--draft` no longer leaves the ticket in AI Testing
  ([#876](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/876)), and a refused event now names the first condition it failed, such as a missing `Resolves #N` line
  ([#846](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/846)).
- `milestone assign` takes one issue number and prints success only for what GitHub confirms, instead of patching the first number of a list and reporting all of them
  ([#562](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/562)).
- `create-subtask` puts the child on its parent's milestone, or the one `--milestone` names, and says so ([#617](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/617)).
- The milestone engine sees a finished Epic and names every Epic it sets aside, so a release no longer disappears at the moment it is ready to cut
  ([#560](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/560)).

#### SRS: `sf srs write`, `spawn`, `apply-update`

- `sf srs write` and the other SRS actions refuse an unknown option with exit code 2 before anything is written; `--dry-run`, which does not exist, used to be ignored and created a full duplicate tree
  ([#877](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/877)).
- A feature's `businessValue` and `scope` are rendered on its page ([#843](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/843)).
- The feature page shows DS descriptions and lists the FRs related to each UR ([#850](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/850)).
- A new version can be written under a feature created in an earlier batch, by naming the feature page in `epic.parentId` ([#899](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/899)).
- The UR, DS, TC and NFR items carried by FR candidates and versions are listed in the feature's tables instead of being dropped silently
  ([#900](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/900)).
- An FR added to an existing version appears in the version's FR table and change list and in the feature's tables, and `apply-update` puts its additions in those tables rather than under "Added …"
  headings ([#917](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/917)).
- A version title or requirement id that already exists under the feature is refused before any write, so two sessions can no longer produce duplicate versions and ids
  ([#919](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/919)).
- An FR whose acceptance criteria exceed Notion's 2000-character limit in a table cell is written, split across several text objects
  ([#916](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/916)).
- `sf srs spawn` adds the Epic and Stories to the project board in Backlog ([#836](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/836)), fills their bodies from the FR and version pages: user
  requirements, acceptance criteria, business value, scope ([#837](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/837)), and labels the Stories with the complexity their FR states
  ([#901](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/901)).
- `spawn --reconciliation-plan` works when spawn creates the version Epic itself, and the Epic owns the Stories instead of the drafting ticket
  ([#855](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/855)).
- `transition-drafting <N> ai-draft` no longer fails in every project: it prints the drafting procedure, or writes a drafted spec with `--spec <file>`
  ([#849](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/849)).
- `srs-cli.sh` finds a globally installed CLI (`npm i -g saasfoundryai-cli`) ([#835](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/835)).

#### Skills and harness

- The `.agents` skill projection no longer corrupts inline code ending in `!` ([#903](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/903)).
- Codex receives the complete shared skills, including `sf-srs` and the workflow status documents ([#828](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/828)).
- `sf-srs`, `sf-workflow`, `sf-tool-github-projects` and the Jira, Linear and Notion tool skills declare a frontmatter description, so agents discover them by their trigger keywords
  ([#829](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/829)).
- A harness without SRS no longer registers the `UserPromptSubmit` hook that points to a missing script ([#827](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/827)), and no longer installs
  `sf-integration-rules`, which targets the generated NestJS/React stack ([#831](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/831)).
- `sf-git-commit` and `sf-git-fix-pr-comments` commit in the format the manifest declares (`workflow.commitFormat`) ([#830](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/830));
  `sf-git-create-pr` targets `workflow.prTargetBranch`, `sf-utils-fix-errors` no longer speaks pnpm, and `sf-git-merge` is limited to rebasing the ticket branch
  ([#430](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/430)).
- The `.claude/README.md` and `CLAUDE.md` templates list only skills that exist ([#425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/425)).
- `sf-integration-rules` documents the RBAC v2 scopes, the administration routes and the direct-call-or-wrapper hook table ([#432](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/432)).
- The Figma tool skill no longer ships private team and project IDs, and the `sf-srs` installer warns when a script cannot be made executable
  ([#433](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/433)).
- `read-project.sh` of the `sf-tool-saasfoundry` skill works again with the catalogue returned by `sf modules list --json` ([#866](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/866)).

#### Generated application: Docker, CI, deployment, branding

- The generated production Dockerfiles and deployment run: Prisma generation with the multi-file schema, workspace packages copied, the right start path, working health checks, a writable log
  directory, an nginx that follows API redeploys, and deployment workflows that no longer target a Synology NAS ([#861](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/861)).
- Dockerfiles build on the Node version `.nvmrc` declares, so `npm ci` no longer fails on the npm 11 requirement inside `docker build`
  ([#860](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/860)).
- Deployment workflows wait for the tests of the pushed commit and deploy only when they pass ([#889](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/889)).
- A monorepo deployment now receives the MailerSend configuration in its server `.env` ([#888](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/888)).
- Generated applications name the project, not SaaSFoundryAI, in their emails, browser tab, header and logo placeholder, through `APP_NAME` and `VITE_APP_NAME`
  ([#886](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/886)), and in the OpenAPI title, description and contact, which no longer carry the CLI author's address
  ([#884](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/884)).
- `@prisma/adapter-pg` is aligned with `prisma` and `@prisma/client` ([#862](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/862)).
- With the storage module, the generated `organization.service.spec.ts` passes the project's own lint ([#863](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/863)).
- The generated required CI gate is exposed from the start of a run, so a draft run's success no longer satisfies a ruleset while the ready run is still validating
  ([#847](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/847)).
- Generated workflows use Node.js 24 action releases pinned by commit, ending the deprecation warnings ([#848](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/848)).
- The generated impact validation passes its own format check and no longer runs the end-to-end suite on almost every commit ([#867](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/867)).

#### Tooling

- Commit validation in the CLI repository checks only what a commit touches and keeps Docker out of the pre-commit hook ([#852](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/852),
  [#878](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/878)).
- The lifecycle test lane retries `npm ci` on a registry network reset instead of failing ([#908](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/908)).

## [1.0.0] - 2026-09-27

### Added

#### CLI commands

- **`sf modules`** ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)) — `list`, `info`, and `match` catalogued modules (email, storage, analytics) with weighted keyword scoring.
- **`sf skill`** ([#61](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/61)) — `install`, `update`, `uninstall` skill bundles; `sf uninstall --all` for full cleanup. Includes stale-version
  detection and per-bundle `.version` manifests.
- **`sf feedback`** ([#62](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/62)) — `request` new modules, `bug` to report issues, `list` community requests, `vote` with 👍 / 👎 / comment.
  Deduplication and preference tracking built in.
- **`sf tools`** — manage multi-account credentials for Atlassian, Notion, Figma, and other external services.

#### Non-interactive mode

- `sf new --non-interactive` with full flag surface for scripted scaffolding ([#58](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/58)).
- `sf update` flags: `--dry-run`, `--conflict-strategy theirs|ours|manual`, `--accept-template-updates` ([#59](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/59)).

#### Workflow system

- Two end-to-end guarded presets: Team with seven statuses and Solo with five; projects can also create, save, and reuse Custom status templates as an advanced extension point.
- 4 complexity levels (bug / low / medium / complex) with adaptive ceremony — analyze depth, plan approval gates, adversarial review for complex tickets.
- Complete GitHub Projects workflow adapter; experimental Jira and Linear adapters; complete Notion SRS backend without claiming it as a full workflow tracker.
- GitHub Projects CLI helper (`github-projects-cli.sh`) with sub-issue linking via GraphQL.
- Workflow enforcement: subtask closure as you go + parent-transition gating ([#79](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/79)).

#### Skills ecosystem

- **`sf-workflow`** — one complexity-adaptive workflow skill replaces the former split workflow variants.
- **`sf-tool-saasfoundry`** ([#18](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/18)) — catalogue-aware anti-reinvention guardrails, feedback orchestration, and discovery helpers for `sf new`
  / `sf update`.
- Module catalogue schema with enriched metadata ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)).
- Project awareness helper (`read-project.sh`) for skill consumers ([#106](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/106)).
- Anti-reinvention scoring that classifies user intent against the catalogue ([#123](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/123)).

#### Infrastructure

- Impact-aware local and GitHub validation for SaaSFoundryAI and generated monorepo/multirepo projects, with a conservative full fallback and one stable required gate
  ([#797](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/797)).
- Split pre-commit / pre-push checks for fast local feedback and explicit Docker validation during AI testing ([#33](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/33)).
- Codecov integration with coverage badge in README ([#33](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/33)).
- On-disk project schema cache with `cache-clear` escape hatch ([#137](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/137)).
- Scaffolded GitHub Projects CLI sync + drift guard ([#138](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/138)).

### Changed

- Workflow configuration consolidated in `.saasfoundry.json` (previously split with the deprecated `.saasfoundry-workflow.json`).
- `getAvailableModules` now routes through the module catalogue for enriched metadata ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)).

### Fixed

- Generalize non-interactive missing-values error message ([#59](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/59)).
- `_cache_fresh` now branches on `OSTYPE` so GNU `stat` returns the right field ([#135](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/135)).

## [1.0.0-beta]

Initial beta release. The generator scaffolds production-ready SaaS projects with:

- **Backend**: NestJS 11 + Prisma 7 (driver adapters) + PostgreSQL 16 + JWT + Passport + Zod 4.
- **Frontend**: React 19 + React Router v7 + Vite 7 + TailwindCSS 4 + Radix UI (unified) + ShadCN UI + React Query + React Hook Form + Zod 4 + i18next.
- **Infra**: Docker multi-stage builds + Nginx + dedicated `saasfoundry-network`.
- **Topologies**: monorepo and multirepo.
- **Optional modules**: email (MailerSend), storage (S3), analytics (Umami).
