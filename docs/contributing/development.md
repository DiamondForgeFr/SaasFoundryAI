# Development

How to contribute to the SaaSFoundryAI CLI itself — set up the repo locally, run the test matrix, and stay in line with the conventions Husky enforces on every commit.

If you only want to use the CLI on a generated project, the page you want is [Quick start](/getting-started/quick-start). This page is for people changing the **scaffold engine** (the templates,
installers, and migrations that generate user projects).

## Prerequisites

- **Node.js ≥ 22** — the repository's `.nvmrc` currently pins `22.15.0`; `package.json` enforces Node `>=22.0.0`. `nvm use` reads the file directly.
- **npm ≥ 10** — also enforced via `devEngines.packageManager`.
- **Docker + docker-compose** — required for the database in dev (`docker-compose.db.yml`) and for the Docker-based E2E test matrix in `tests/docker/`.
- **Docker network** — create the shared external network once: `docker network create saasfoundry-network`. Without it, `docker compose up` fails on the API service in any generated project.
- **GitHub CLI (`gh`)** — needed to drive the workflow CLI (`workflow-cli.sh`) and `github-projects-cli.sh`. Auth once with `gh auth login`.

Lifecycle lane resolution uses the repository's TypeScript runtime and has no separate `jq` dependency.

The workflow and board CLIs are bash over **`jq`**, and their specs run the `jq` on your PATH: 1.7.1 on macOS (`/usr/bin/jq`), 1.8.1 on GitHub's `ubuntu-latest`. The two disagree on some filters
(since jq 1.8, `null | rtrimstr(...)` is an error, #1305), so `npm run test:jq-compat` runs those specs again under the release GitHub ships. It downloads that jq once, checks its SHA-256 and keeps it
in `node_modules/.cache/`: nothing to install. The local CI runs it as its `jq-compat` job; offline, point `SF_JQ_COMPAT_BIN` at a jq of the pinned version. The GitHub unit job warns when the runner's
jq is no longer the pinned one: move `JQ_PIN` in `scripts/jq-compat.ts` to it, checksums included (#1308).

## Repository layout

The high-level shape is documented in [`AGENTS.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/AGENTS.md) — the same file every coding agent, Claude Code included, reads at session
start. Key directories:

| Path                          | Purpose                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `src/commands/`               | CLI entry points wired to Commander (`new.ts`, `update.ts`, `workflow.ts`, `srs.ts`, `status.ts`, …)       |
| `src/builders/`               | Scaffold builders — `monorepo.builder.ts`, `multirepo.builder.ts`, `db.builder.ts`, etc.                   |
| `src/installers/`             | Reusable module installers (email, storage, analytics, srs)                                                |
| `src/migrations/`             | Manifest + module migration registries — see [Migration framework](#migration-framework-non-negotiable)    |
| `scaffolds/blueprints/`       | Base project templates (`api/`, `web/`, `db/`, `s3/`)                                                      |
| `scaffolds/overlays/`         | Topology overrides (`monorepo/`, `multirepo/`) and module overlays (`modules/email/`, `modules/storage/`)  |
| `scaffolds/skills-templates/` | Skill templates that ship into generated projects (sf-srs, sf-workflow, sf-integration-rules, …)           |
| `tests/docker/`               | Real lifecycle E2E lanes — browser → API → PostgreSQL for fresh generation and update                      |
| `tests/skill-check/`          | The skill check — rule ledger, byte ceilings and plan-only agent replay for the agent-facing documents     |
| `.claude/skills/`             | Local copies of the skills the scaffolds ship — the files the drift guard lists are byte-equal             |
| `.claude/docs/`               | Reference docs the agent reads during dev (architecture-modules, architecture-skills, migration-framework) |

For deeper guidance on how to add or modify a module or skill, read the architecture docs the agent uses:

- `.claude/docs/architecture-modules.md` — how modules compose (blueprint markers + overlay files + installer)
- `.claude/docs/architecture-skills.md` — the writing standard for agent-facing documents, the skill template shape and the drift-guard contract
- `.claude/docs/migration-framework.md` — every breaking manifest or module change must ship through this

The immutable previous-release lifecycle fixture has a separate maintainer runbook in
[`tests/docker/fixtures/previous-release/1.0.0-beta/README.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/tests/docker/fixtures/previous-release/1.0.0-beta/README.md). Follow it
when adding or refreshing historical update coverage.

## Local setup

```bash
# 1. Clone
git clone https://github.com/DiamondForgeFr/SaasFoundryAI.git
cd SaaSFoundryAI

# 2. Install
nvm use         # reads .nvmrc → Node 22.15.0
npm install

# 3. Build (one-shot)
npm run build

# 4. Watch the CLI while you work
npm run dev
```

To run your local checkout against a real project:

```bash
npm link                       # publishes the in-repo `sf` binary on your PATH
cd /tmp
sf new --project-name local-test --structure monorepo
```

`npm unlink -g saasfoundryai-cli` reverts to whatever you had installed globally before.

## Build, test, format, lint

| Command                                               | What it does                                                                                          | When to run                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `npm run build`                                       | `tsc` — emits `dist/`                                                                                 | Before publishing or running the CLI standalone                              |
| `npm run dev`                                         | `tsc -w` — incremental compile while editing                                                          | While developing                                                             |
| `npm run format`                                      | Writes Prettier formatting for sources and documentation                                              | Before staging a formatting change                                           |
| `npm run format:check`                                | Checks Prettier formatting without modifying files                                                    | Read-only formatting validation                                              |
| `npm run lint`                                        | ESLint with the flat config in `eslint.config.mjs`                                                    | Before pushing                                                               |
| `npm test`                                            | Jest across all four projects (`unit`, `integration`, `e2e`, `smoke`)                                 | While iterating                                                              |
| `npm run test:unit`                                   | Just the unit project (fastest)                                                                       | Quick local feedback                                                         |
| `npm run test:integration`                            | Just integration tests (filesystem builders, scaffolds, installers)                                   | When changing builders / installers                                          |
| `npm run test:e2e`                                    | E2E tests (CLI command surface)                                                                       | When changing command wiring                                                 |
| `npm run skill:check`                                 | Rule ledger, links and byte ceilings of the skills and instructions                                   | After editing a skill or its documents; no model                             |
| `npm run test:staged`                                 | Classifies the staged snapshot and runs only its configured validation lanes                          | What Husky runs before every commit                                          |
| `npm run test:impact -- --base <ref> --head <ref>`    | Classifies a Git range and executes its configured validation lanes                                   | Targeted local or CI-equivalent validation                                   |
| `npm run test:pre-commit`                             | Compatibility alias for `test:staged`                                                                 | Existing local tooling                                                       |
| `npm run test:pre-push`                               | Exact normal lifecycle lane: fresh monorepo full, fresh multirepo full, previous-release update smoke | Explicitly during AI Testing, before the PR leaves draft; record the results |
| `npm run test:full`                                   | Format check, lint, build, package check, all Jest projects, and the full Docker lifecycle matrix     | Releases, classifier changes, and final deep validation                      |
| `npm run test:docker` / `npm run test:docker:full`    | Exhaustive four-check lane: fresh generation and update for both topologies                           | Release, scheduled, or deep local validation                                 |
| `npm run test:docker:normal`                          | The same three-check lane used by ordinary non-draft PRs                                              | Required AI Testing validation                                               |
| `npm run test:docker:list -- --lane normal`           | Lists stable check name, scenario, browser depth, and outer budget                                    | Inspecting the CI contract                                                   |
| `npm run test:docker:scenario -- <name> --depth full` | Builds the shared image once and runs one lifecycle                                                   | Targeted reproduction                                                        |

The impact classifier fails wide: lockfiles, root build configuration, workflow/classifier changes, unknown paths, and invalid ranges select full validation. See
[Impact-aware validation](/guide/impact-aware-validation) for the path matrix and dry-run commands.

### A test run leaves the checkout untouched

Every spec file starts in a scratch directory of the run, never in the checkout, and a spec writes only into a temporary directory it creates. A Jest run that changes a tracked file of the checkout it
ran from fails after its summary and names each file. The usual cause is a spec that moves into a temporary project with `process.chdir` and times out: its `afterEach` moves back while the command it
started is still writing. Inspect the change with `git diff`, restore it with `git restore`, then give the spec absolute paths or a wider budget. A file you edit yourself during the run is reported
too: rerun the suite ([#1382](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1382)).

### A spec does not depend on the machine

A spec that fails, then passes on the same commit, hides a real defect behind a rerun. Four rules avoid its usual causes ([#1655](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1655)):

- **Ports**: listen on port 0 and read the port the system gave from `server.address()`. `npm run check:spec-ports` refuses a port number given to `listen`; it runs on every commit and on GitHub,
  inside `npm run test:impact-contract`.
- **Signals and keys**: send them on the event they have to interrupt, never after a delay, nor on a line displayed before that event. When the command shows nothing at that moment, have its test
  double write a file and wait for that file: `file:<path>` in `src/__tests__/helpers/pty-session.py`, `blockUntilFile` in `src/__tests__/helpers/machine-time.ts`.
- **Time**: do not compare a duration on the clock with a limit that assumes a fast machine. Check what happened (no wait was asked for, the result is not a timeout) with `delaysOf`, or measure the
  processor time with `cpuMs`. Wait for the end of a process with `untilGone`, not with a fixed pause.
- **Loops**: one test for each case, rather than one test that runs a script dozens of times under one limit. `eachJqCall` does it for each jq call of a script.

Do not raise a limit or retry a test to silence a failure: find the cause. On GitHub, when a test fails, then passes when the failed jobs of the same run are rerun, the job summary and a warning name
it: open a ticket for it. A new run of the same commit is not compared with the earlier one.

The Unit, Integration and E2E jobs on GitHub also measure the coverage of what they run and send it to Codecov, each under its own flag; the Integration job runs the smoke suite.

## Conventional commits + commitlint

Every commit message goes through `@commitlint/cli` with the rules in `commitlint.config.js`. The pattern is:

```
<type>(#<ticket>): <description>
```

- **`<type>`** — one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build`, `revert`
- **`(#<ticket>)`** — required scope. Every change is tied to a GitHub issue (the workflow CLI enforces this end-to-end). Use the delivery parent or child ticket number as appropriate.
- **Header length** — capped at 100 characters. Keep the description short; put detail in the body.

Examples:

```
feat(#317): SRS intent-detector calibration — dataset + tuning + failure-mode doc
fix(#292): apply prettier normalization on color rejection case
docs(#388): enforce migration framework on breaking changes (CLAUDE.md)
```

A `chore:` without a ticket is rejected. Use `chore(#000): ...` only for genuinely repository-wide housekeeping (CI tweaks, lock-file bumps) and document why in the body.

## Husky hooks

Husky installs three hooks under `.husky/`:

| Hook         | What it runs                                                            | How to bypass                                                    |
| ------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `commit-msg` | `commitlint` — rejects commits that don't match the convention above    | Don't. Fix the message.                                          |
| `pre-commit` | `npm run test:staged` — read-only validation selected from staged paths | `--no-verify` on `git commit`. Reserve for emergencies.          |
| `pre-push`   | RC version management and WIP checks; no automatic Docker run           | Keep enabled; run heavy validation explicitly during AI Testing. |

The pre-commit hook never rewrites files. If `format:check` fails, run `npm run format`, inspect and stage the result, then create the commit again.

RC branches and tags, protected release targets, weekly schedules, and manual runs execute the exhaustive lane. Ordinary working-branch pushes and ready PRs classify their Git range and start only the
selected lanes. Run and record the ticket's required lifecycle validation during AI Testing, before the draft PR leaves draft.

Draft PRs provide the diff and the test plan without running test/build CI. This repository runs the Solo workflow, which has no Human testing: at the end of AI Testing, once the test report is posted
and the required local CI statuses are green on the PR head, the session runs `workflow-cli.sh ready-pr <ticket>` (a delegated agent stops before it), which starts full CI. The developer then reviews
and merges. Later ready-PR pushes rerun it; `draft-pr <ticket>` returns the PR to draft and cancels obsolete CI.

## Migration framework — non-negotiable

The migration framework (Epic #310) only delivers value if **every** breaking change runs through it. Inline shims in `sf update`, ad-hoc type mutations, and "the user can fix their manifest manually"
shortcuts reintroduce exactly the cross-version drift the framework was built to prevent.

- **Manifest shape changes** — Any breaking change to `SaaSFoundryManifest` (renaming a field, removing one, restructuring a sub-block) MUST ship as a numbered migration in
  `src/migrations/manifest/NNN-<name>.ts`, registered in `src/migrations/manifest/index.ts`, with a JSON-schema delta in `schemas/saasfoundry-manifest.schema.json` and a golden fixture pair under
  `src/__tests__/unit/migrations/fixtures/NNN-<name>/`. Never mutate manifests inline in commands; never bump `manifestVersion` without registering a migration.
- **Module file-set changes** — Any breaking change to a module's installed file set (renaming a service file, splitting an installer's deposited files, requiring a new env var) MUST bump the
  installer's `currentVersion` in `<name>.installer.ts` AND ship a `ModuleMigration` on its `migrations` array. Use `writeMigratedFile` from `src/migrations/module/conflict.ts` so user-edited files
  fall back to a `.saasfoundry.new` sidecar.

Read [`.claude/docs/migration-framework.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/migration-framework.md) before editing `src/types.ts`,
`schemas/saasfoundry-manifest.schema.json`, any installer's deposited templates, or anything under `src/migrations/`. It covers the registry pattern, the file-naming convention, the conflict-aware
writer, and worked examples for both manifest renames and module file splits.

## Workflow — never bypass statuses

We dogfood our own ticketing flow, on the Solo preset (`workflow.template` in `.saasfoundry.json`). Every code change moves through:

```
Backlog → In progress → AI testing → In review → Done
```

- There is no Ready and no Human testing: the developer works alone, and the pull request review (`In review`) is the human gate. `AI testing → In review` needs no `nature:*` label.
- Read `.claude/skills/sf-workflow/statuses/<N>-<name>.md` before any transition — the file lists the steps and the exit conditions.
- Use the workflow CLI: `.claude/skills/sf-workflow/workflow-cli.sh update-status <ticket> <status> --reason "..."`. Don't drag cards in the GitHub Projects UI manually — the CLI runs the guards (PR
  existence, complexity label, parent-status mirror, …) the UI doesn't know about.
- Child tickets are native GitHub sub-issues, not checkboxes. Create them via `.claude/skills/sf-workflow/workflow-cli.sh create-subtask`.
- Normal children own a branch and PR. A bundled child is one atomic commit on its delivery parent's branch, carries `nature:bundled-pr`, and may go AI Testing → Done after validation — see
  `.claude/skills/sf-workflow/SKILL.md` "Nature axis".

Generated projects choose their own preset (the seven-status team preset, the five-status Solo preset or a custom workflow): agents read `workflow.statuses` in the manifest instead of generalizing
this repository's.

Full guidance: [Workflow skill SKILL.md](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/skills/sf-workflow/SKILL.md).

## Adding a module or a skill

These flows are documented in dedicated reference docs because they have their own constraints (drift-guard for skills, blueprint markers + overlay files + installer for modules):

- **Adding a new module** — read [`.claude/docs/architecture-modules.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-modules.md). Cover the markers, the
  overlay layout, the installer's `currentVersion` + `migrations`, the manifest delta, and the lifecycle/fast-test signal mapping you'll update under `tests/docker/`.
- **Adding or editing a skill** — read [`.claude/docs/architecture-skills.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md). Cover the
  `scaffolds/skills-templates/<name>/` source tree, the files the drift-guard test pins byte-equal to their `.claude/skills/<name>/` copy, and the SKILL.md / scripts split.
- **Writing for agents** — the same document opens with the
  [writing standard](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md#writing-standard-for-agent-facing-documents) every skill, status document and
  generated instruction follows: three tiers, pointers that lead with their trigger, one source of truth per rule, sizes in bytes. A change to one of them updates its rule ledger and passes
  `npm run skill:check`; the plan-only agent replay that compares an agent's behaviour before and after is described in
  [`tests/skill-check/README.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/tests/skill-check/README.md).

### Scaffold lockfiles

`sf new` installs every generated project from a lockfile shipped in `scaffolds/overlays/`: `multirepo/api/` and `multirepo/web/` for a multirepo, `monorepo/root/package-lock.json` for a monorepo. A
change that moves a dependency in a template `package.json` refreshes the matching lock in the same commit, under Node 24.19.0 and npm 11 (the generated projects' runtime):

- **multirepo**: in the overlay directory, `npm install --package-lock-only`, then `npm ci --dry-run`;
- **monorepo**: `npm run locks:monorepo`. Its workspaces are spread over three overlays and named with `{{PROJECT_NAME}}`, so the script renders a monorepo with every dependency-adding module on,
  resolves the lock there and writes it back. `-- --update <package>...` is the targeted update for an advisory, `-- --regenerate` the full resolution of a dependency-upgrade ticket.

`src/__tests__/unit/scaffold-lockfiles.spec.ts` and `src/__tests__/integration/builders/monorepo-lockfile.spec.ts` fail when a lock no longer matches the generated `package.json` files. The pins, the
overrides and the advisory floors are described in [`.claude/docs/embedded-dependencies.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/embedded-dependencies.md).

## Releasing

Releases run from `master`. RC Git hooks validate state but never mutate commits or create tags:

1. From `develop`, branch `rc-X.Y.Z` (e.g. `rc-2.0.0`). Move the release ticket to **In progress** here, to **AI testing** once the branch is pushed and to **In review** once its PR is ready, all
   before the merge deletes the branch (see [A release ticket](/workflow/github-integration#a-release-ticket)).
2. Before the first push, run `npm version X.Y.Z --no-git-tag-version`, update the changelog, and commit both with the release ticket scope.
3. Push the RC branch and open its PR to `master`. The branch version must be `X.Y.Z` (a release candidate `X.Y.Z-N` is cut on the same branch, see [Release candidates](#release-candidates)), and the
   full Docker matrix must pass.
4. Merge with a merge commit, update the local `master`, verify its exact commit and package contents, then create and push the annotated `vX.Y.Z` tag.
5. Pushing the tag starts **Publish stable package** (`.github/workflows/publish-stable.yml`):

   - The workflow waits for the tag's own Tests run (the exhaustive lane) and stops unless it succeeds.
   - It then requests the `npm-production` deployment. Approve it in the run page.
   - It reads the channel from the tag alone: `vX.Y.Z` publishes under `latest`, `vX.Y.Z-N` under `next`, and any other tag is refused.
   - It verifies the tag, that the tagged commit is on the release branch (a candidate: on its `rc-X.Y.Z`), the version, that the version is not on npm yet, the changelog section and the package
     boundary.
   - It runs `npm publish --provenance --access public` under that dist-tag, then creates the GitHub Release from the `## [X.Y.Z]` section of `docs/changelog.md`.

   A failed run can be retried with `gh workflow run publish-stable.yml --ref vX.Y.Z -f tag=vX.Y.Z`.

6. Synchronize the release commit back to `develop` with a `master` → `develop` PR, merged with `gh pr merge <N> --merge`: name the method, because the GitHub button keeps the last one used and a
   rebase or a squash merges nothing here. Then move the release ticket to **Done**, and verify a clean global install.

npm authenticates the workflow through [trusted publishing](https://docs.npmjs.com/trusted-publishers): GitHub Actions OIDC, with provenance. No token is stored or renewed. One-time setup on
npmjs.com, done once for the package:

- Go to the package, then **Settings**, then **Trusted publishing**, and choose **GitHub Actions**. Enter:
  - organization `DiamondForgeFr`;
  - repository `SaasFoundryAI`;
  - workflow `publish-stable.yml`;
  - environment `npm-production`.
- Under **Publishing access**, choose **Require two-factor authentication and disallow tokens**.

The `npm-production` environment requires a maintainer review and deploys only from `v*` tags, which covers `vX.Y.Z-N`. Two rules for the tag you push: a **public** `vX.Y.Z` tag goes on the merge
commit in `master`, never before the RC pull request is merged; a **candidate** `vX.Y.Z-N` tag goes on its `rc-X.Y.Z` branch, never anywhere else.

The v1 release also has divergent legacy `master` history. Its RC branch must first record that history with `git merge -s ours --no-ff origin/master`; see release ticket #488 for the verified
commands. Do not use `-X ours`, which can retain non-conflicting stale files.

For the v1.0 / v2.0 acceptance rubric, see [`.claude/docs/release-objectives.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/release-objectives.md).

### Release candidates

A release candidate is published to npm under the `next` dist-tag, so that a project can move onto it with the usual upgrade path (see
[Follow release candidates](/guide/updating-projects#follow-release-candidates-the-next-channel)) before the public release. `latest` never moves. The first candidate of the 1.6.0 line is `v1.6.0-1`.

1. On `rc-X.Y.Z`, write the version `X.Y.Z-N` (`N` counts from 1, with no leading zero: `npm version X.Y.Z-1 --no-git-tag-version`) and the `## [X.Y.Z-N]` section of both changelogs, and commit them.
   The pre-push hook accepts `X.Y.Z-N` on `rc-X.Y.Z`, in addition to `X.Y.Z`, and refuses a version whose tag already exists: bump `N` for each new candidate.
2. Push the branch, then create and push the annotated `vX.Y.Z-N` tag on it. The release steps of `.molten/project.json` do both.
3. The tag starts the same **Publish stable package** workflow, with the same wait for the tag's Tests run, the same `npm-production` approval and the same provenance. It publishes under `next`, then
   creates a GitHub prerelease that is not the latest release.
4. Check the result with `npm run publish:check`: `next` names the candidate and `latest` has not moved.

Three layers keep a candidate off `latest`: the workflow derives the dist-tag from the tag alone, with no input to choose it; the `prepublishOnly` guard refuses a prerelease version under any dist-tag
but `next`, and a public version under any but `latest`; and the tagged commit must be on `origin/rc-X.Y.Z` (a public tag: on the release branch). The retry of a failed run is the same command as
above with the candidate tag, and only while `rc-X.Y.Z` still exists on `origin`: once the branch is merged and deleted, publish the next candidate instead.

The trusted publisher entry stays bound to `publish-stable.yml`, so one workflow serves both channels and no second entry is needed. A candidate is not gated by the
[milestone gate](/guide/workflow-system#the-milestone-gate), which gates the release pull request, so the public release only. After the public release, `next` stays on the last candidate:
`npm dist-tag` cannot run from the workflow without a stored token, and `sf status` tells a project that follows `next` that the public release is out.

## Reporting bugs and proposing features

- **Bug**: open an issue with the `bug` label and a minimal reproduction. The maintainer will triage to `complexity: bug` and route through the workflow.
- **Feature**: open an issue describing the user-visible outcome first, the implementation second. Big proposals usually become an Epic with child Stories.
- **Security**: do not file a public issue. Email the maintainer at the address in `package.json`.

## See also

- [`AGENTS.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/AGENTS.md) — the agents' session prompt; mirrors most of this page in operational form
- [Workflow skill](/skills/core-skills) — full reference for the workflow CLI and status transitions
- [Module system](/guide/module-system) — user-facing view (what modules are and how to add them to a project)
- [Model replay bench](/contributing/model-bench) — the maintainer tool that measures models on real fixed tickets of this repository (`npm run bench`)
- [Architecture: modules](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-modules.md) — internal reference for adding new modules
- [Architecture: skills](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md) — internal reference for adding new skills, and the writing standard for
  agent-facing documents
- [Migration framework](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/migration-framework.md) — required reading before any breaking change

### Synchronizing the review button with GitHub Projects

The **Ready for review** button triggers `.github/workflows/pr-review-sync.yml`. It checks the live PR and its linked ticket, then uses the guarded workflow CLI to move the ticket to **In review**.
Clicked too early — the ticket still in AI testing on a workflow that requires Human testing, or not yet in testing — the job moves nothing and succeeds with a notice that names the next step; it
fails only when the event, the ticket association or the ticket labels are wrong. A pull request whose head branch names no ticket under `workflow.branchNaming` (for example `chore/sync-back-v1.1.0`,
the post-release sync-back into develop) has nothing to sync: the job succeeds with a notice and moves nothing. A release branch (`rc-*`) still synchronizes when it targets the release branch, and a
ticket branch still fails without its `Resolves #N` line. A pull request that delivers only part of a ticket that stays open says `Part of #N` instead, naming the branch ticket: the job succeeds with
a notice, on the click as on the merge, and the ticket does not move. Configure the `SF_PROJECTS_TOKEN` Actions secret with repository access and write access to the organization Project. GitHub's
default Actions token cannot access Projects; see
[GitHub's Projects automation documentation](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/automating-projects-using-actions).

The listener must first be merged into the repository default branch. It runs on `pull_request`, not `pull_request_target`: since 2026-12-02 GitHub blocks `pull_request_target` in public repositories
unless an Actions policy allows it, and every run of the earlier listener failed at startup ([#1409](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1409)). It runs the workflow and the CLI of
the PR branch merged into its target (once merged, the commit the target received), for branches of this repository only: write access is the trust boundary, and no Actions policy is needed. A PR with
a merge conflict runs no listener until the conflict is resolved. It requires the native closing-issue link to agree with the configured branch ticket, and preserves all status guards. Missing
credentials or linkage fails visibly; rerun after correcting configuration. Use the CLI manually for fork PRs or clicks made before installation; Dependabot PRs are skipped, since they get no
`SF_PROJECTS_TOKEN` and name no ticket. Existing custom listeners are preserved during skill installation; `sf update` moves an unedited earlier listener to `pull_request` and proposes the new one
beside an edited one as `pr-review-sync.yml.saasfoundry.new`.
