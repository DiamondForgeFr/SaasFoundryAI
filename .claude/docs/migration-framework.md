# Migration framework

> Where: `src/migrations/`. Owner: anyone shipping a breaking change. Status: ships in v2.0.0 (Epic #310). Closes release objective C4.

SaaSFoundryAI runs `sf update` against projects that may be many CLI versions behind. Two things have to migrate together:

1. **Manifest shape** — the `.saasfoundry.json` schema (e.g. renaming a field, restructuring a sub-block).
2. **Module on-disk shape** — files inside the user's project that an installer originally laid down (e.g. renaming a service file, adding a new env var).

Both run through the same registry pattern: a contiguous chain of numbered, single-step migrations the dispatcher walks until it reaches the current target.

---

## Manifest migrations

**Where**: `src/migrations/manifest/NNN-<kebab-name>.ts`.

**Contract** (`src/migrations/manifest/types.ts`):

```ts
export interface ManifestMigration {
  from: number
  to: number
  name: string
  up(manifest: SaaSFoundryManifest): SaaSFoundryManifest
}
```

- `from` and `to` are monotonic; `to === from + 1`.
- `up` is **pure** and **idempotent** — running it twice on its own output must be a no-op. The dispatcher relies on this so a half-applied chain can be re-run safely.
- `up` MUST set `manifestVersion = to` on the returned manifest.

### How to add one

1. Find the next number: `ls src/migrations/manifest/` — the last shipped migration's `to` is your new `from`.
2. Create `NNN-<name>.ts`. Export a `migrationNNN: ManifestMigration`. Keep it small — one schema concern per migration.
3. Register it in `src/migrations/manifest/index.ts` by appending to the `manifestMigrations` array. Order matters: the registry is contiguity- checked at boot.
4. Bump the JSON Schema in `schemas/saasfoundry-manifest.schema.json` so IDE validation matches the new shape.
5. Add a golden fixture pair under `src/__tests__/unit/migrations/fixtures/NNN-<name>/`:
   - `before.json` — a manifest at the `from` shape
   - `after.json` — the same manifest after `up()` runs The harness in `src/__tests__/unit/migrations/golden-fixtures.spec.ts` picks them up automatically.
6. Run `npm run test:pre-commit` to validate the chain end-to-end.
7. Add the case to `src/__tests__/integration/commands/update.spec.ts` (a project at the `from` version is migrated by `sf update`, `--dry-run` lists the step and writes nothing, a second run is a
   no-op), and move the drift guard in `src/__tests__/unit/migrations/drift-guard.spec.ts` to the new target version. A migration that changes what `sf new` writes also changes the shared helper that
   builds that shape (for `005-declare-ci-placement` it is `defaultCiBlock()` in `src/ci/placement.ts`, used by the migration, by `sf new` and by legacy adoption), so that a new project and a migrated
   one hold the same value.

### Worked example — renaming a manifest field

`modules.emailService` (flat enum) → `modules.email = { provider, version }` (versioned object). Lifting a flat enum into a versioned object also gives future module migrations a per-module `version`
key to dispatch on.

See:

- Migration: `src/migrations/manifest/002-restructure-email.ts`
- Fixtures: `src/__tests__/unit/migrations/fixtures/002-restructure-email/`
- Schema delta: `email` block added to `schemas/saasfoundry-manifest.schema.json`, `emailService` removed from `required`
- Read sites updated in lockstep: `src/commands/{new,update,modules}.ts`, `scaffolds/skills-templates/tool-saasfoundry/scripts/read-project.js` (latter ships in generated projects — must read both
  shapes for backward compat with un-migrated projects)

The dispatcher logs `Manifest migrated: vX → vY` per run, with one line per applied migration. Idempotent — a second `sf update` is a no-op.

### A new entry in a list the project owns

`workflow.issueTypes` is read as a closed list, and no step of `sf update` merges defaults into it: a type the harness adds reaches an existing project through a migration only
(`006-declare-spike-type`, #1533). Append the entry, keep every other one as written, leave alone a list that already names it, and leave an absent or empty list as it is. Take the entry from the
constant the presets use (`SPIKE_ISSUE_TYPE`, `src/workflow/issue-types.ts`). Because a migration runs once, a project that removes the entry later keeps it out, which a reconciler run on every update
could not tell.

A migration stays pure: what has to happen outside the project (here, the type of the GitHub organisation) is a step of `sf update` that runs after the manifest is written, asks before it writes
anything shared, calls nobody on a dry run or a scripted one, and never fails the update (`src/commands/update.issue-types.ts`).

---

## Module migrations

**Where**: declared on the installer via the `migrations: ModuleMigration[]` array exported from each `<name>.installer.ts`, or a sibling `<name>.migrations.ts` it imports.

**Contract** (`src/migrations/module/types.ts`):

```ts
export interface ModuleMigration {
  from: number
  to: number
  name: string
  up(projectDir: string, manifest: SaaSFoundryManifest): Promise<void>
}

export interface ModuleInstaller {
  name: string
  currentVersion: number
  migrations: ModuleMigration[]
}
```

- Same `from`/`to`/`name` discipline as manifest migrations, but per module.
- `up` mutates files in `projectDir`. The dispatcher (not the migration) bumps `manifest.modules.<name>.version` on success.
- Use `writeMigratedFile` from `src/migrations/module/conflict.ts` instead of `fs.writeFile` so user-edited files fall back to a `.saasfoundry.new` sidecar — same UX as the 3-way template merge.
- `up` may return a `ModuleMigrationManifestPatch` (`src/migrations/module/types.ts`) for what only the migration can know and the manifest must record: the complete `ports` block when it chose a
  port, and `fileHashes` for the template files it rewrote in place. The dispatcher merges the patch into the manifest it returns, never into the one `up` received. Return the new baseline of every
  file written in place: without it the template update that follows `sf update` reads the file the migration just wrote as a file the user edited, and reports a conflict nobody made as soon as the
  template moves again. A file that went to a sidecar keeps its old baseline, it is still the user's.
- A migration that rewrites a **template** file must produce what a fresh `sf new` renders, byte for byte, from the same shared helpers the installer uses (a unit test compares the two). The module
  installer holds the chain, so a helper both need lives in a third file (`email.service-template.ts`), never in an import cycle.
- Files that depend on each other move together: when one of them cannot be written in place, propose all of them as sidecars (the email v1 → v2 migration holds the service back when the schema it
  reads is edited).

### How to add one

1. Find the next number for the module: `installer.migrations.at(-1)?.to ?? installer.currentVersion` is your new `from`. Installed modules are stamped with `currentVersion` (1 before any migration),
   and the dispatcher only runs migrations whose `from` is at least the installed version: a first migration `from: 0` never runs. The harness's `drop-stack-skills-without-stack`
   (`src/installers/harness.migrations.ts`, 1 → 2) is the first module migration shipped, and the first to remove files.
2. Add the migration to the installer file's `migrations` array (or pull into a sibling file and re-export — a `migrations/NNN-<name>.ts` folder per installer is fine once the chain grows).
3. Bump the installer's `currentVersion` to match the new `to`.
4. Register a synthetic-fixture integration test in `src/__tests__/integration/commands/update.module-migrations.spec.ts` if the migration touches files (the harness mocks the installer registry so
   you can drop in a single-migration installer for the test).
5. Run `npm run test:pre-commit`.

### Worked example — splitting a service file across two files

You ship `MailerSendService` originally as one file (`mailersend.service.ts`) and decide to split it into a thin entrypoint + helper module (`mailersend.service.ts` + `mailersend.helpers.ts`).

```ts
// src/installers/email.installer.ts
export const emailInstallerMeta: ModuleInstaller = {
  name: 'email',
  currentVersion: 2, // bumped from 1
  migrations: [
    {
      from: 1,
      to: 2,
      name: 'split-mailersend-helpers',
      up: async (projectDir, manifest) => {
        const apiPath = manifest.structure === 'monorepo' ? 'apps/api' : '.'
        const servicePath = `${apiPath}/src/modules/email/services/mailersend.service.ts`
        const helpersPath = `${apiPath}/src/modules/email/services/mailersend.helpers.ts`

        const current = await fs.readFile(`${projectDir}/${servicePath}`, 'utf8')
        const { trimmedService, helpers } = splitOutHelpers(current)

        await writeMigratedFile(projectDir, servicePath, trimmedService, manifest)
        await writeMigratedFile(projectDir, helpersPath, helpers, manifest)
      }
    }
  ]
}
```

If the user has hand-edited `mailersend.service.ts`, both writes land as `.saasfoundry.new` sidecars and the user reconciles manually. If untouched, the migration runs in-place and
`modules.email.version` jumps to 2.

The example above is hypothetical; the shipped one is the same module's `add-dev-mail-catcher` (v1 → v2, #976, `src/installers/email.migrations.ts`). A project generated before the development mail
catcher gets, from `sf update`: the Mailpit service in `docker-compose.dev-services.yml` (created when the project has none), `MAIL_CATCHER_URL` in the local `.env`, the service and the environment
schema that read it, and `ports.mail` in the manifest, on the first free port from 8025. It shows the three things a migration of a module that owns published ports needs: the free-port choice
(`resolveMailCatcherPort`, which returns a recorded port untouched), the manifest patch, and a `preview` for `sf update --dry-run`. The new `ports.mail` field itself needed no manifest migration: an
additive optional field with a default (8025) for the manifests that lack it (see "When NOT to add a migration").

---

## Harness refresh vs module migrations (#451)

Harness deposits (`.claude/skills/sf-*`, `.claude/docs`) follow the CLI version through **FLOW 1b of `sf update`** — a three-way merge (baseline = `manifest.fileHashes` harness subset, current = disk,
target = fresh deposit) scoped to the tracked paths. Routine template improvements (rewording a SKILL.md, adding a doc) ship through this refresh automatically: **no migration needed**.

Reserve `ModuleMigration`s on `harnessInstallerMeta` for **structural** changes to the deposits: renaming a skill directory, splitting a script, removing a file (the refresh never auto-deletes —
`remove` actions are intentionally dropped). Those migrations use `writeMigratedFile` like any module and bump `modules.harness.version`.

A split needs none when **nothing a project holds stops working**: the old script keeps every command it had, the moved ones as forwarding shims, so a call, a permission or a habit that names the old
path still works, and the refresh deposits the new file (a template addition, three-way merged like any other). #1513 moved the pull request commands from `github-projects-cli.sh` to the new
`github-pr-cli.sh` this way. A split that leaves the old path without a command, renames a file the project calls, or needs a project's own edited copy rewritten is structural: it ships a migration.
Say in the pull request which of the two it is, and why.

#1543 moved the rules of ticket creation (rule 8, the nature refusals, a child's milestone) from `github-projects-cli.sh` to a new `ticket-rules.sh` that `workflow-cli.sh` applies, and made the
adapter refuse a creation that did not come through `workflow-cli.sh`. It ships **no migration**, and the pull request says why. The refresh deposits the new file and the two rewritten scripts
together, each three-way merged, and a call through `workflow-cli.sh` (the path every caller of this repository and every skill already named) keeps its arguments, messages and exit codes. What stops
working is one path, the adapter called directly for a creation, on purpose: it refuses with exit `2` and prints the `workflow-cli.sh` command to run. A migration could not mend that, since the
callers that name the old path are the project's own scripts, which a migration never rewrites. The mixed states of a refresh in part never create a ticket without the rule: a project's edited adapter
keeps its copy beside a `.saasfoundry.new` sidecar and `workflow-cli.sh` applies the rules before calling it; a project's edited `workflow-cli.sh` keeps its copy and the refreshed adapter refuses,
saying which command to run and where the sidecar is. `update.harness-refresh.spec.ts` ("a refresh behind (#1543)") holds the three cases.

#1576 replaced the sketch `tools/jira/jira-cli.sh` with a router, `lib/http.sh` and `lib/credentials.sh`, and removed its commands (`create-subtask`, `update-status`, `transition`, `status`, `list`).
It ships **no migration**. The refresh deposits the new files and three-way merges the script, and no manifest field changes. `sf tools add` could not set the removed commands up (they read secrets it
did not write), `workflow-cli.sh` refuses the Jira adapter since #1503 and no skill or script of the harness calls them; each one now exits `1` and names what replaces it, rather than "unknown
command". The secrets the sketch read (`~/.claude/credentials/jira/`, `.claude/skills/sf-tool-jira/.env`) are the user's own files, which a migration does not delete: the documentation says to delete
them. A project's edited `jira-cli.sh` keeps its copy beside a `.saasfoundry.new` sidecar. `jira-cli.connection.spec.ts` holds the removed commands.

#1575 added `workflow.ticketKey` and the workflow skill's `lib/ticket-key.sh`. It ships **no migration**: the field is optional and its absence is the behaviour a project already has (the case of
"When NOT to add a migration", as `workflow.lines` in #1432), and the file is a new deposit. `sf workflow set-ticket-key` changes the style at the developer's request
(`src/workflow/apply-ticket-key.ts`): that is no migration either, and the changed `.husky/workflow-branch-guard.mjs` is a template update that behaves as before without the field. A migration that
must align `workflow.commitFormat.pattern` with a key calls `commitPatternInStyle` (`src/workflow/commitlint-config.ts`), which is pure and idempotent.

#1577 added `workflow.jira` and the Jira skill's `lib/mapping.sh`, which `jira-cli.sh` sources. It ships **no migration** for the same reason: the block is optional and additive, and only a Jira
project, which no release can set up yet, is asked for it. The refresh deposits the new file with the script that sources it.

The project key a Jira manifest holds in `workflow.projectUrl` is another matter: the field stops being allowed there, so **migration 007** (`007-jira-project-key`) moves the key to
`workflow.ticketKey` and removes the URL. It touches the manifest only, and `sf update` then calls `applyTicketKey` (`src/commands/update.ticket-key.ts`) for commitlint, the instructions and the apps
of a multirepo project. That step runs on every update and compares the files with the key, not with the migration: a run cut short between the two is finished by the next one. A URL that names no
key, or another one than `workflow.ticketKey`, is kept and reported: a key is never guessed.

Boundaries to respect:

- The `sf-` prefix under `.claude/skills/` is reserved for deposits — user-authored skills outside it are never tracked nor touched.
- `AGENTS.md` and `.claude/settings.json` are user-owned: managed through targeted merges (generated-region refresh, workflow-section re-injection, hook merging), never the file sweep. A pre-#937
  `CLAUDE.md` is moved into `AGENTS.md` by the harness v3 → v4 migration (#938).
- A merged, user-owned file is never written with `writeMigratedFile` (it replaces an untracked file) and its migration never fakes a baseline in `fileHashes`. The harness v4 → v5 migration
  (`wire-delegation-capture`, #935) shows the shape: it calls the merge `sf update` runs on every run (`src/harness/harness-settings.ts`), which keeps the project's keys, writes nothing when nothing
  is missing, and sends the proposal to `.claude/settings.json.saasfoundry.new` when the file is a link, not JSON, or has a `hooks` / `permissions` shape the merge would have to overwrite. The
  every-update merge only adds; removing a rule (the `revoke` list) belongs to the one-shot migration and `sf agents refresh`, and each removed rule is named. It has a `preview` for `--dry-run` and
  never writes the delegation consent.
- A bridge the CLI generates changes text across releases: recognise the bytes of every published release by hash (`src/harness/released-bridge-hashes.ts`, generated from
  `src/__tests__/fixtures/released-bridges/`, see its README), never by equality with the current text alone. Capture a release's fixtures when it ships.
- Scaffolded projects refresh their harness through FLOW 1 (full template regen) — FLOW 1b only runs on non-scaffold manifests (`isScaffoldManifest()` is the gate; the marker is `modules.email`, never
  the mere presence of the `modules` block).

## When NOT to add a migration

- **Adding a new optional field to the manifest with a sensible default** — the JSON schema keeps validating older manifests; no migration needed.
- **Pure refactor that doesn't change on-disk shape** — fixing a typo in a comment, renaming a variable inside an installer that doesn't reach files in the user's project.
- **Changes only to `sf new`** — migration framework only matters for users upgrading from an older CLI version. New projects start at the latest shape by definition.

If unsure, ask: "Will a project scaffolded one CLI version ago see a correctness regression after `sf update`?" If yes, you need a migration.

---

## Reference: registry layout

```
src/migrations/
├── manifest/
│   ├── 001-add-schema-url.ts
│   ├── 002-restructure-email.ts
│   ├── 003-classify-harness-capability.ts
│   ├── 004-ticket-scoped-branch-naming.ts
│   ├── 005-declare-ci-placement.ts
│   ├── 006-declare-spike-type.ts
│   ├── 007-jira-project-key.ts
│   ├── index.ts            # exports `manifestMigrations` array
│   ├── registry.ts         # `runManifestMigrations`, `targetManifestVersion`
│   └── types.ts            # `ManifestMigration`
└── module/
    ├── conflict.ts         # `writeMigratedFile` (sidecar-aware writer)
    ├── registry.ts         # `runModuleMigrations`
    └── types.ts            # `ModuleMigration`, `ModuleInstaller`

src/installers/
├── registry.ts             # `moduleInstallers` (single source of truth)
└── <name>.installer.ts     # each exports `<name>InstallerMeta`
```

The two dispatchers run in order inside `src/commands/update.ts`: manifest first (so module migrations see the upgraded shape), modules second (so any subsequent template regeneration sees the
post-migration versions).
