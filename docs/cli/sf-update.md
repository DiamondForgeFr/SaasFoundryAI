# sf update

Evolve a managed project safely. `sf update` is the lifecycle command for an existing SaaSFoundryAI project. It discovers the project through `.saasfoundry.json`, migrates managed metadata and modules
when required, compares upstream templates with your current files, and can add capabilities you did not select at creation time.

```bash
sf update [options]
```

::: tip Preview first

Use `sf update --dry-run --json` before an automated or substantial update. A preview does not write project files or run installers, and its versioned report always states `"mutated": false`.

:::

## The update lifecycle

| Stage                      | What `sf update` does                                                                                                | Safety boundary                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **1. Discover**            | Reads the root manifest and classifies the technical stack, harness, topology, modules, and versions.                | A missing or inconsistent manifest stops the normal update.        |
| **2. Recover and migrate** | Recovers an interrupted technical transition, then runs pending manifest and module migrations on an applied update. | Version stamps advance only after their migration succeeds.        |
| **3. Plan**                | Recreates the selected template in isolation and computes module additions or a profile transition.                  | Dry run keeps generation and provider effects isolated.            |
| **4. Compare**             | Compares recorded base hashes, current bytes, and new template hashes.                                               | User changes become explicit conflicts.                            |
| **5. Apply**               | Writes safe additions/updates and follows the selected conflict strategy.                                            | The default writes sidecars instead of overwriting diverged files. |
| **6. Record**              | Persists the resulting capabilities, module versions, ports, ownership, and new baselines.                           | Future runs start from the last completed state.                   |

Run the command from the directory that owns the relevant `.saasfoundry.json`. For a multirepo profile transition, that is the root coordinator, not an API or web projection.

## The manifest is the shared contract

`.saasfoundry.json` connects three concerns:

- **CLI reproduction:** topology, ports, selected modules, providers, and generation choices tell the current CLI what the project is.
- **Safe ownership:** `fileHashes` records the content SaaSFoundry last managed; `unmanagedPaths` keeps adopted or user-owned paths outside that boundary.
- **Development harness:** workflow, agent, tool, and SRS configuration tells coding hosts which project rules and integrations are active.

Commit manifest changes with the files they describe. Do not copy a manifest from another project or edit hashes by hand: the update algorithm relies on their relationship to the actual repository.

## Preview without mutation

Human-readable preview:

```bash
sf update --dry-run
```

Machine-readable preview:

```bash
sf update --dry-run --json > saasfoundry-update-plan.json
```

`--json` requires `--dry-run`. The CLI reserves stdout for one versioned JSON object and sends diagnostics to stderr. A report can list template actions, pending module migrations with the change each
would make (`moduleMigrations`), module selections, profile-transition blockers, reason codes, and executable remediation without exposing candidate file contents or requiring provider secrets.

A dry run does not become an authorization token for a normal update. Review it, keep the Git tree clean, then run the apply command with the same intent.

### Every file the update writes

The preview lists every file the real update writes, under the section that writes it:

| Report section          | Files                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `templateUpdate`        | The generated application files of a scaffolded project.                                                                                                                                    |
| `harnessRefresh`        | The harness deposits: `.claude/skills/sf-*` and `.claude/docs/`.                                                                                                                            |
| `agentInstructions`     | The generated region of `AGENTS.md`, the host rules (`.claude/rules/`), the shared skill copies (`.agents/skills/`), the tier agents of every declared host, `.codex/hooks.json`.           |
| `harnessSettings`       | `.claude/settings.json`.                                                                                                                                                                    |
| `codexInstructionLimit` | `.codex/config.toml`.                                                                                                                                                                       |
| `manifestWrites`        | `.saasfoundry.json`, with the parts rewritten (`version`, `fileHashes`, `language`, `workflow.issueTypes`, `security`), and `.molten/project.json` when its `ci.security` would be written. |

A dry-run report also carries `dependencyScan` (the scans the project already has and whether a real run would ask: see [A project that already has a scan](#a-project-that-already-has-a-scan)), and
`spikeType` when the update brings the `sf-spike` type: `addedToManifest`, and `board`, which is `to-check` (a real interactive run reads the types of `organisation` and asks before it creates one),
`apps` (the root of a multirepo project: `sf update` has to run in each path of `apps`), `no-board`, `unsupported-host`, `no-organisation`, `unreadable-list` or `other-tool` (see
[Spikes in an existing project](#spikes-in-an-existing-project)). A Jira project gets `ticketKey` when the update has something to do or to say about its project key (see
[The project key of a Jira project](#the-project-key-of-a-jira-project)).

`agentInstructions` is rendered from the project as the template or harness refresh would leave it: a skill file the refresh adds also shows its shared copy under `.agents/skills/`. Each list
(`update`, `add`, `conflict`, `remove`) holds project-relative paths, so the files of each host read under their directory. The human-readable preview counts them per host, and the real update closes
with the same counts for what it wrote.

`.codex/hooks.json` matters most: Codex skips a hook whose text changed until it is trusted again with `/hooks`.

## Three-way file comparison

For each managed path, the CLI compares:

| Input       | Meaning                                                | Source                             |
| ----------- | ------------------------------------------------------ | ---------------------------------- |
| **Base**    | The bytes last recorded as managed.                    | `.saasfoundry.json` → `fileHashes` |
| **Current** | The bytes currently in your working tree.              | Read at update time.               |
| **Target**  | The bytes the current CLI generates for this manifest. | Isolated regeneration.             |

That produces conservative actions:

| Situation                                                            | Result                                           |
| -------------------------------------------------------------------- | ------------------------------------------------ |
| Template did not change.                                             | No action.                                       |
| Template changed and current still equals base.                      | Update in place.                                 |
| You already have the target bytes.                                   | No action.                                       |
| Template and current both diverged from base.                        | Conflict strategy.                               |
| Target adds a path that is absent.                                   | Add it.                                          |
| Target adds a path occupied by different user bytes.                 | Conflict strategy.                               |
| Target removed a managed file and current still exactly equals base. | Remove it through the guarded managed-file path. |
| Target removed a file you changed.                                   | Preserve it.                                     |

Paths recorded in `unmanagedPaths` stay outside the ownership map. A new template or module path occupied by different current bytes becomes a conflict. A late module is staged away from the project
and passed through those collision checks before its version or dependencies are committed.

## Conflict strategies

| Strategy             | Diverged-file behavior                                             | Use when                                                                              |
| -------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `save-new` (default) | Keeps your file and writes the target as `<path>.saasfoundry.new`. | You want a reviewable manual merge.                                                   |
| `keep`               | Keeps your file and writes no sidecar.                             | Your version is deliberately authoritative.                                           |
| `replace`            | Overwrites your file with the generated target.                    | You have committed or backed up the tree and intentionally want the template version. |

```bash
sf update --accept-template-updates --conflict-strategy save-new
```

`--accept-template-updates` skips the interactive confirmation for non-conflicting template changes. It does not turn `save-new` or `keep` conflicts into successful module installation: unresolved
module collisions keep that module unstamped and skip its dependency refresh until you resolve the paths and rerun.

::: danger `replace` discards local bytes

The CLI does not create a backup of the overwritten file. Commit the working tree first and inspect the preview before choosing `replace`.

:::

## Pinned versions and the lockfile

A template refresh can change the versions a `package.json` pins (the 1.2.0 stack refresh moved dozens of them). Your `package-lock.json` still holds the previous ones, and a plain `npm install` does
not replace them: it keeps the previous versions hoisted at the root, where every peer resolves them (`@nestjs/jwt`, `@nestjs/swagger`, `react-dom`), and nests the new pins under the workspace that
declares them. The project then has two copies of `@nestjs/common` and `@nestjs/core`, or a `react` and a `react-dom` of different versions: `nest build` fails on `INestApplication` (TS2345), the web
unit tests on "Incompatible React versions", and the shared UI package on two `@types/react`.

`npm dedupe` does not fix it: it moves the shared copy to the newest version in range, not to the pin. Removing only the lockfile does not either, because npm builds on the installed `node_modules`.
Resolving the lockfile again, with `node_modules` and `package-lock.json` both removed, gives one copy of each.

When an applied update changes a pinned version (or an `overrides` entry) in a `package.json` that a `package-lock.json` resolves (the root of a monorepo, each app of a multirepo), it names the pins
and the lockfile, then:

| Run                                         | What happens                                                                                                                                                                                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interactive                                 | It asks whether to resolve the lockfile again now. On yes, it re-creates `package-lock.json` and `node_modules` under the Node version of the project's `.nvmrc`, then runs `npm ls` on the pinned frameworks and reports any installed twice. |
| Interactive, answered no                    | It prints the command to run, below.                                                                                                                                                                                                           |
| `--non-interactive`                         | It installs nothing and prints the command to run, below.                                                                                                                                                                                      |
| The resolve fails (network, a registry)     | The previous lockfile and `node_modules` are put back, the command to retry is printed, and the update exits with code 1. The template update itself is already recorded.                                                                      |
| A `package.json` conflict left as a sidecar | Nothing is resolved, since the file on disk did not change: the update says the sidecar changes pins, and to resolve the lockfile once it is merged.                                                                                           |
| No `package-lock.json`                      | Nothing is said: the first `npm install` resolves the new pins.                                                                                                                                                                                |

The command, from the directory that holds the lockfile, under the Node version of its `.nvmrc` (`nvm use`):

```bash
rm -rf node_modules package-lock.json && npm install
npm ls @nestjs/common @nestjs/core react react-dom @types/react @types/react-dom @prisma/client prisma --all
```

The second line lists each of those frameworks with every version installed; after the resolve each appears in one version. TypeScript is not checked: the API pins 5.9 and the web app 6 on purpose.
Commit the new `package-lock.json` with the update. A framework still installed twice after the resolve is pinned by a dependency of your own: `npm ls <name> --all` shows which one.

### The Prisma client follows the Prisma pin

The API commits its generated Prisma client under `src/generated/prisma`, and that client stamps the Prisma version that generated it. When the update moves the `prisma` (or `@prisma/client`) pin of
the API, for example 7.10.0 → 7.10.1 in the 1.2.0 stack refresh, the client still carries the previous version, and the next `prisma generate` (the database scripts, the e2e setup) rewrites it and
leaves the tree dirty. Which of the two cases applies depends on the lockfile resolve above:

| The lockfile resolve                                     | The Prisma client                                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ran and succeeded (interactive, answered yes)            | `sf update` regenerates it right after, with `npx prisma generate` in the API directory under the Node version of its `.nvmrc`. Commit it with the update.                     |
| Did not run (`--non-interactive`, answered no) or failed | The command is printed among the steps, after the lockfile resolve: `cd apps/api && npx prisma generate` in a monorepo, `npx prisma generate` from the API app in a multirepo. |
| The generate fails                                       | Its error and the command to retry are printed, and the update exits with code 1.                                                                                              |
| A `package.json` conflict left as a sidecar bumps Prisma | The sidecar notice adds the same command, to run once the merge is installed.                                                                                                  |

Run the command after the dependencies are installed at the new pin: `prisma generate` uses the installed Prisma CLI.

### The API client follows its codegen

A monorepo commits the API client orval generates under `packages/api-client/src/generated`, and its pre-commit hook runs `codegen:check`: `npm run codegen`, then a comparison with the committed
client. The output depends on the orval pin of `packages/api-client`, on the prettier pin that formats it, and on the two files orval reads besides the OpenAPI snapshot, `orval.config.ts` and the
mutator `src/http-client.ts`. When the update changes one of them, for example orval 8.28.1 → 8.47.0 in the 1.2.0 stack refresh, the committed client no longer matches and the first commit after the
update is refused. `sf update` aligns it the way it aligns the Prisma client:

| The update                                                                              | The API client                                                                                                                                |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Moved the orval or prettier pin, and the lockfile resolve ran and succeeded             | `sf update` regenerates it right after, with `npm run codegen` at the root under the Node version of its `.nvmrc`. Commit it with the update. |
| Moved the pin, and the resolve did not run (`--non-interactive`, answered no) or failed | `npm run codegen` is printed among the steps, after the lockfile resolve.                                                                     |
| Rewrote `orval.config.ts` or `src/http-client.ts` and moved no pin                      | An interactive run regenerates it at once (the installed orval is already the right one); a `--non-interactive` run prints `npm run codegen`. |
| The codegen fails                                                                       | Its error and the command to retry are printed, and the update exits with code 1.                                                             |
| A `package.json` conflict left as a sidecar bumps orval or prettier                     | The sidecar notice adds `npm run codegen`, to run once the merge is installed.                                                                |

The codegen reads the OpenAPI snapshot on disk (`apps/api/docs/openapi.json`), which the update does not touch: the API rewrites it when it starts. A change to the API contract shows up there at the
next start, and `npm run codegen` then aligns the client as usual. A multirepo has no API client package: nothing applies.

## Migrations and recovery

Updates can involve three distinct mechanisms:

1. **Manifest migrations** bring older manifest schemas to the current version.
2. **Module migrations** run each installed module's ordered migration chain and advance its module version only after success.
3. **Template refresh** applies the file comparison above; it is not itself a production database migration.

### Spikes in an existing project

A project generated before the [`sf-spike` type](/workflow/github-integration#spikes-the-sf-spike-type) receives it from `sf update`, in two steps.

**In the manifest.** Migration 006 (`declare-spike-type`) adds `sf-spike` at the end of `workflow.issueTypes`. Every other entry stays as it is and where it is: a type of your own, a renamed or
recoloured one. A type you removed is not put back. A list that already names `sf-spike` is left alone, and so is a project with no `issueTypes` or an empty list, whose tickets have no type. The
migration runs once: if you remove `sf-spike` afterwards, no later update adds it again.

**On the board.** A GitHub issue type belongs to the organisation, so creating one changes every repository of it. `sf update` never does it without your answer:

| Case                                                               | What `sf update` does                                                                                                                              |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| In a terminal                                                      | Reads the types of the organisation, names those your manifest declares and it lacks, and asks before it creates them. The default answer is No.   |
| `--non-interactive`, or no terminal                                | Does not call GitHub, and prints the command to run.                                                                                               |
| `--dry-run`                                                        | Does not call GitHub. Says what the real run would do; with `--json`, under `spikeType`.                                                           |
| The board belongs to a personal account                            | Creates nothing: GitHub has issue types in organisations only, so `create-ticket spike` refuses there.                                             |
| No board, a board that is not on github.com, or another tool       | Creates nothing, and says why or what is left to do, without naming the host.                                                                      |
| The root of a multirepo project                                    | Does not look at the board: tickets are opened from the apps. Names each app where `sf update` has to run; its own update asks.                    |
| An entry of the list is not an object with a name                  | Does not look at the board, and says so: the workflow scripts refuse such a list.                                                                  |
| A workflow script you edited does not know spikes yet              | Does not look at the board: a type created then would serve nothing here. Names each `.saasfoundry.new` proposal to merge first, then the command. |
| No network, or no right on the organisation                        | Prints the reason and the command. The rest of the update is not affected, and its exit code does not change.                                      |
| The update fails before that, or you press Ctrl-C at that question | Prints the command before it ends, since no later update comes back to it. On Ctrl-C it also names the `--add-modules` it did not add.             |

The question covers every declared type the organisation lacks, `sf-spike` or another. The command it prints does the same work later, and needs the `admin:org` scope:

```bash
.claude/skills/sf-tool-github-projects/github-projects-cli.sh ensure-issue-types
```

A project without the GitHub board skill gets a `gh api` command instead, which creates `sf-spike` alone. In a multirepo project each app has its own manifest: run `sf update` in each app too.

### The project key of a Jira project

An older manifest names its Jira project by a URL, `https://your-domain.atlassian.net/browse/ABC`. A Jira project is now named by its key. Migration 007 (`jira-project-key`) reads the key in
`workflow.projectUrl`, writes it in `workflow.ticketKey` and removes the URL. In the same run, commitlint, the generated instructions and the apps of a multirepo project follow the key, as with
[`sf workflow set-ticket-key`](/cli/sf-workflow#ticket-keys): commits and branches are then written with `ABC-12`, no longer with `#12`.

A key is never guessed, and no output shows the URL:

| Case                                                                                                                            | What `sf update` does                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.ticketKey` already has the same key                                                                                   | Removes the URL.                                                                                                                                                                        |
| The URL names no key, such as a dashboard                                                                                       | Keeps the URL. Says to run `sf workflow set-ticket-key <KEY>`, then to remove `workflow.projectUrl`.                                                                                    |
| `workflow.ticketKey` has another key, or issue numbers                                                                          | Keeps both, and says the same.                                                                                                                                                          |
| An app of a multirepo project names another key or tool                                                                         | Brings no file to the key, names the app and gives the command that makes the whole project follow the root.                                                                            |
| An app still holds a URL that names no key                                                                                      | Names the manifest of that app, where you remove the URL (`appsWithUrl`).                                                                                                               |
| The workflow section has the URL of the manifest in its `Project URL` line                                                      | Replaces the line with the `Project Key` line, at the root and in each app.                                                                                                             |
| `AGENTS.md`, `CLAUDE.md` or `README.md` has the host of the old URL elsewhere, or another `Project URL` in the workflow section | Keeps the line, and names the file and the line number, not the content (`siteLines`). The host is searched only while a manifest still has the URL, and a file over 1 MiB is not read. |
| `sf update` runs in an app beside its root                                                                                      | Says to run it in the root, which sets the key for the whole project (`runInRoot`).                                                                                                     |
| You edited a file that follows the key                                                                                          | Keeps your file, with the new version in `<file>.saasfoundry.new`.                                                                                                                      |
| The run was cut short after the manifest                                                                                        | The next `sf update` finishes it. A `Project URL` line may stay in the workflow section: `sf status` names it.                                                                          |
| `--dry-run`                                                                                                                     | Writes nothing. Says which files would follow; with `--json`, under `ticketKey` (`written`, `sidecars`, `byHand`, `urlKept`, …).                                                        |

### CLAUDE.md moves to AGENTS.md (harness v4)

`AGENTS.md` is the single instruction file every coding agent reads, Claude Code included (2.1.277 or later). A project installed before it keeps its instructions in `CLAUDE.md`, and Claude Code
ignores `AGENTS.md` while a `CLAUDE.md` exists. The harness v3 → v4 migration moves them, section by section, in the root and in each app of a monorepo or multirepo:

| `CLAUDE.md` section                                                                     | Where it lands                                                                                      |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Your own sections, the `## Workflow System` section                                     | `AGENTS.md`, verbatim and in the same order                                                         |
| A template section still identical to a version SaaSFoundry shipped                     | `AGENTS.md`, in its current tool-neutral wording                                                    |
| A shipped section the generated region now holds (onboarding, capabilities, file edits) | Dropped: the `saasfoundry:generated` region at the end of `AGENTS.md` regenerates it                |
| An edited copy of one of those sections                                                 | `AGENTS.md`, verbatim under **Kept from CLAUDE.md for review**: merge what you need, then delete it |
| Claude-only notes (session hook, `/sf-<name>` skills, permissions)                      | `.claude/rules/claude-code.md`, deposited when Claude Code is declared                              |

`CLAUDE.md` is removed only once `AGENTS.md` is written and every moved section is read back in it. If `AGENTS.md` is a file you wrote rather than the generated bridge, nothing is overwritten: the
proposal goes to `AGENTS.md.saasfoundry.new` and both files stay until you merge them. A `CLAUDE.local.md` is never deleted; the update reports it, because while it exists Claude Code still ignores
`AGENTS.md`.

The generated bridges are recognised by their bytes, whichever release wrote them: the published v1.0.0 and v1.0.1 as well as the current CLI. A `CLAUDE.md` that is only the generated bridge to an
`AGENTS.md` is removed, because it hides `AGENTS.md` from Claude Code; it is not treated as a `CLAUDE.md` you wrote, which would have left your `AGENTS.md` beside a sidecar. An `AGENTS.md` that is
only the generated bridge to your `CLAUDE.md` is replaced, not kept as a file of yours.

A section moved verbatim can name a file the move deletes: a project-structure tree line such as `└── CLAUDE.md     # API-specific context`, or "Check `apps/api/CLAUDE.md`". The update points each
such reference at the `AGENTS.md` beside it (`apps/api/CLAUDE.md` becomes `apps/api/AGENTS.md`), so the moved text does not name a file that no longer exists. It does so only where the text leaves no
doubt: a path with a directory, or an entry of a drawn tree, that names a `CLAUDE.md` the update removes. A bare name in running text ("Update CLAUDE.md when…") can label the file as well as name it,
so it is kept as you wrote it and reported (see the preview below, and the notice the update prints). A `CLAUDE.md` that stays (an app whose `AGENTS.md` you wrote), `CLAUDE.local.md`,
`~/.claude/CLAUDE.md`, a link to another site and every other word keep their text. A project moved by release 1.1.0, which left those references behind, gets what is still there reported by
[`sf status`](/cli/sf-status#agent-instructions) (`instructionReferences`) and edits it by hand.

Preview the move first: `sf update --dry-run --json` lists every section under `moduleMigrations`, with its action (`move`, `refresh`, `drop`, `keep-for-review`), its source and its target. Each
reference it would point at an `AGENTS.md` is its own `rewrite` entry, with the line of `CLAUDE.md` it comes from; each bare name it would leave is a `report` entry with its line.

When adding a technical stack to a harness project, SaaSFoundry uses a journaled transaction. A later `sf update --target-profile full` first attempts safe recovery if a previous process stopped
mid-transition. If it cannot prove a complete commit or safe rollback, it stops and reports the unresolved paths rather than guessing.

Application database changes remain an operator action. Review generated Prisma or SQL changes and use the generated project commands appropriate to your environment; `sf update` does not promise to
migrate production data.

### Tier agents

Every update refreshes the [tier agents](/cli/sf-agents#tier-agents) of the declared coding agents from the current routing grid and the project's `routing` overrides: an untouched file is rewritten,
an edited one gets a `.saasfoundry.new` sidecar. A managed harness without an `agents` list is treated as Claude Code and receives the `.claude/agents/sf-<tier>.md` files only; its other instruction
files are left as they are.

### Delegation capture and permissions (harness v5)

`.claude/settings.json` is your file, and `sf update` keeps two things current in it on **every run**, with no prompt and no flag (`--non-interactive` included):

- the **hooks**: the one that puts the project status in front of the session at its start (`SessionStart`, which runs the project's own CLI and not a bare `sf`, see
  [the session-start hook](/cli/sf-status#the-session-start-hook)), and those that record each routed delegation in the clone's ledger (`SubagentStop` for the `sf-<tier>` agents, `PostToolUse` on the
  delegation tool), see [capture and signals](/cli/sf-agents#capture-and-signals);
- the **guard hook** (`PreToolUse` on the Bash and PowerShell tools), which refuses an agent's own escape hatch, `--skip-local-ci` and nature label, and a delegated agent's merge, `ready-pr` and
  delegation consent, see [the guard hook](/cli/sf-agents#the-guard-hook). v1.1.0 had none: the update adds it, next to a `PreToolUse` hook you wrote, which stays;
- the **permission rules** that let the agent read a route, the delegation consent and the routing report without asking, while the forms that write evidence (`--record`, `--retry-of`) still ask.

It is the same merge as `sf agents refresh --scope shared`, so `sf agents refresh` is no longer required after an update for these. The harness v4 → v5 migration (`wire-delegation-capture`) is that
merge too: a harness installed by an earlier release, v1.0.1 included, gets it on the update that raises it to v5, together with the tier agents and the `AGENTS.md` move that every update already did.
Nothing else is deposited by the migration, and it never writes the consent to delegate: only your own answer records it (`sf agents delegation`).

| Situation                                                                                                                                   | Result                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The file lacks the hooks or the rules.                                                                                                      | They are merged in. Your own keys, hooks and rules stay, in their order; the summary names the file.                                                                                                                                       |
| The file has everything.                                                                                                                    | Nothing is written: same bytes, same modification time, nothing printed.                                                                                                                                                                   |
| There is no file.                                                                                                                           | It is created with the harness's hooks and rules.                                                                                                                                                                                          |
| The file is a symbolic link, a hard link, or text that is not a JSON object.                                                                | It is left as it is and the merged proposal goes to `.claude/settings.json.saasfoundry.new`; the update goes on.                                                                                                                           |
| `hooks` is not an object, a hook event is not a list of hook groups, `permissions` is not an object, or its `allow` or `ask` is not a list. | Same: it is left as it is and the proposal goes to the sidecar, with the reason in the summary. Merging would have overwritten what you wrote.                                                                                             |
| The hook is the bare `sf agents outcome capture` command a first build wrote.                                                               | It is replaced by the command that resolves the project's own CLI.                                                                                                                                                                         |
| The hook is the capture command v1.1.0 shipped (it discarded the CLI's output).                                                             | It is replaced, in `.claude/settings.json` and in `.codex/hooks.json`, by the command that lets the CLI's decision through; never left beside it. A copy you edited by hand is yours and stays.                                            |
| The `SessionStart` hook is the bare `sf status --claude-friendly --no-network` (or `--agent-friendly`) command that 1.0.x wrote.            | It is replaced by the command that resolves the project's own CLI; your other `SessionStart` hooks stay. A hook you wrote with other flags is yours and stays.                                                                             |
| The capture or guard hook is the command v1.2.0 shipped (it exited silently when the CLI it reached could not run it).                      | It is replaced, in both files, by the command that notes such a CLI in the capture error log (and, for the guard, lets a line that is not one plain command reach it); never left beside it. A copy you edited by hand is yours and stays. |

**The v1.1.0 capture hook is replaced, and Codex has to trust the new one.** The v1.1.0 command ended in `>/dev/null 2>&1`, so a delegate that forgot its closing line could not be asked for it; the
new one lets the CLI's stdout reach the host (see [asking for the missing line](/cli/sf-agents#asking-for-the-missing-line)). The settings merge only adds a command whose exact string is missing, so
the v1.1.0 text is recognised, byte for byte, and replaced in both files. Claude Code reads the new command on its next session. **Codex runs a project hook only once it is trusted, and trust follows
the text of the hook**: when `sf update` or `sf agents refresh` replaces the command in `.codex/hooks.json`, it prints
`.codex/hooks.json: the delegation capture hook was replaced. Codex skips a changed project hook until it is trusted: review and trust it with /hooks, or delegations stay unrecorded.` Until you do,
Codex delegations are not recorded. The notice is given once: the next update finds nothing to replace.

**The guard hook is new, and Codex has to trust it too.** The same merge adds the `PreToolUse` guard to `.claude/settings.json` (matcher `Bash|PowerShell`) and to `.codex/hooks.json` (matcher `Bash`),
after the `PreToolUse` hooks you wrote, which are kept. `sf update` and `sf agents refresh` print
`.codex/hooks.json: the PreToolUse guard hook was added or replaced. Codex skips a project hook until it is trusted: review and trust it with /hooks, or the guard does not run.` once. Until you trust
it, Codex does not run the guard; `sf status` says `guard declared` for Codex and never `enforced`. A project that changed a `PreToolUse` command of its own is not touched.

**The guard now refuses a shell line that is not one plain command, and the update writes nothing for it.** The guard hook also reads the shape of the line an agent is about to run, and refuses a
chain (`&&`, `;`, `||`), a `$(…)` substitution, a loop, an inline script and a file written through a heredoc, naming the split to make (see
[a shell line that is not one plain command](/cli/sf-agents#a-shell-line-that-is-not-one-plain-command)). The default is `refuse`, by absence: a project updated from an earlier release gets it without
a setting in `.saasfoundry.json`, with no `manifestVersion` bump and no migration. After the hooks are in place the update prints one line,
`The guard hook now refuses a shell line that is not one plain command … To flag it without refusing, run sf agents shell-guard warn; to stop checking the shape of a line, run sf agents shell-guard off.`,
and, for a project that already chose, which mode it is in. The line is printed for a harness that declares Claude Code or Codex, and not on a dry run. The update never records the mode: only
`sf agents shell-guard` does. The hook line also changes (the widened filter), which is why the row above replaces the v1.2.0 command and why Codex asks to trust the hook again.

**The update names the CLI the hooks will reach.** The guard and capture hooks run `node_modules/.bin/saasfoundryai`, then `saasfoundryai` on the PATH, never the CLI that ran the update: an
`npx saasfoundryai-cli@<version> update` is gone once it returns. A generated project does not depend on `saasfoundryai-cli`, so its hooks reach the global install, which can be older and lack
`agents guard`. Once the hooks are in place the update says which CLI they reach, `The guard and capture hooks run /usr/local/bin/saasfoundryai 1.3.0.`, and, when that CLI cannot run them or is older
than the version the project was just updated to, says so for each hook and gives the command to upgrade it (`npm install -D saasfoundryai-cli@<version>` in the project, or
`npm install -g saasfoundryai-cli@<version>`). `sf status` reports the same until it is done (see [the guard hook](/cli/sf-status#the-guard-hook)). Nothing is said for a project without these hooks.

No module version is bumped for this: the hook is delivered by the settings merge that runs on every update, not by an installer's file set, so there is no module migration to preview or run. A
project that wrote exactly `sf status --claude-friendly --no-network` itself loses that line on the next update, since it cannot be told from the one the harness wrote; the resolved command takes its
place.

**A plain `sf update` only adds.** It never removes a rule from your `permissions`, so a rule you added on purpose stays, run after run. The only rules the harness ever takes away are the two that a
pre-release build had pre-approved, `Bash(sf agents outcome record *)` and `Bash(sf agents outcome mark *)`: they write evidence the routing acts on, so the harness keeps them asking. That happens
**once, in the harness v4 → v5 migration, and in `sf agents refresh`**, never in the every-update merge, and each rule removed is named in the output (and in the preview of `--dry-run`).

It applies to the root of the project, and to each app repository of a multirepo project that has a `.claude/`. It skips a harness with `managed: false`, one whose declared agents leave Claude Code
out, and a reference-only adoption, whose instructions ask the agent not to change settings, hooks or permissions.

A generated project starts from the same hooks and rules: the three `.claude/settings.json` templates of the scaffold carry them. Because the merge owns the file, it is no longer part of the template
comparison: a template change never turns a file the merge brought up to date into a conflict.

Preview it: `sf update --dry-run` lists the file under `harnessSettings` of the report (`merged`, `created`, `sidecar`), or in the preview of the pending `wire-delegation-capture` migration when the
harness is still below v5.

### The dependency security scan (harness v6)

A project installed before the scan has none. The harness v5 → v6 migration (`add-dependency-security`) deposits `scripts/saasfoundry/dependency-scan.cjs`, `scripts/saasfoundry/dependency-policy.cjs`,
`scripts/saasfoundry/dependency-report.schema.json` (the schema of the report the scan writes), `security/dependencies.json` and `.github/workflows/dependency-security.yml`, with the same bytes
`sf new` writes, and records the baselines of what it wrote so the next refresh follows the CLI.

- A project that already holds the scan from before its report (the same harness version 6) gets the schema file with the next `sf update`, as a new file of the harness; its workflow and script follow
  the CLI like any other tracked file, and a copy you edited stays as it is, with the CLI's version beside it in `<path>.saasfoundry.new`.
- A **harness-only project** with no npm lockfile and no `go.mod` gets nothing, and the update says why: the scan has nothing to read.
- The scan is added at install time only, for now: a project that had nothing to scan then and has something later is told by `sf update` that it carries no scan, and nothing is installed. A project
  that **already runs a scan** of its own is a different case: see [A project that already has a scan](#a-project-that-already-has-a-scan), and `sf security scan replace` to bring it the harness's
  scan.
- A file of that name that the harness did not write, or that you edited, stays as it is; the CLI's version goes to `<path>.saasfoundry.new`.
- `security/dependencies.json` is yours: written when absent, never rewritten.
- A **generated project** receives the same files through the template refresh, like any new template file.

Preview it: `sf update --dry-run` lists the files in the preview of the pending `add-dependency-security` migration. The policy and what blocks are described in
[Dependency security](/guide/dependency-security).

#### Declaring the scan

When the harness's scan is installed, every `sf update` declares it where tools read it: `security.scan` in `.saasfoundry.json`, and `ci.security` in the repository's `.molten/project.json` when it
has one (never created). This is not a migration: the field is optional, and a project without it behaves as before. The step runs on every update, even when nothing else is pending, and a second run
changes nothing.

- A `security.scan` the manifest already holds is never replaced. The `ci.security` of `.molten/project.json` is added when it is missing, and only that key is written: the rest of the file stays byte
  for byte.
- A `ci.security` that **differs** is never overwritten silently. An interactive `sf update` asks (`replace`, `adopt` or `leave`); with `--non-interactive`, `--dry-run` or `--json` the update writes
  nothing, shows both declarations and the command to run, `sf security declare --molten <replace|adopt|leave>`.
- A `.molten/project.json` that cannot be read, or that is a link, is not touched and the update says so.
- In a multirepo each repository is declared in its own manifest and its own `.molten/project.json`.

Preview it: `sf update --dry-run` lists `.saasfoundry.json` (`security`) and `.molten/project.json` (`ci.security`) under `manifestWrites`, and writes nothing. The command, its choices and the shape
of the declaration are in [`sf security`](./sf-security.md).

#### A project that already has a scan

A project has one dependency scan. Before the harness installs its own (the v5 → v6 migration, a template refresh, `sf new --profile harness`), `sf update` looks for one the project already has: a
workflow job that runs a known scanner, a `security.scan` in the manifest, a `ci.security` in `.molten/project.json`. When it finds one, the harness installs no second scan.

- An **interactive** `sf update` asks one question: keep the project's scan, replace it with the harness's, or decide later. The answer is recorded as `security.choice` in `.saasfoundry.json` and the
  question is never asked again. `keep` declares the project's scan and installs nothing; `replace` removes only the whole-file scan workflows you confirm (each defaults to no) and installs the
  harness's scan. A scan job inside a workflow that does other things is named and never edited. Later asks again at the next interactive update.
- A **scripted** `sf update` (`--non-interactive`, `--json`) never installs a second scan, never asks and never removes anything. It names the scan it found and the commands that decide:
  `sf security scan keep` or `sf security scan replace`.
- `sf update --dry-run` asks and writes nothing. With `--json` it reports the scan under `dependencyScan`: the recorded `choice`, the scans `found`, `wouldAsk` (a real interactive run would ask) and
  `harnessMayInstall`. A project with no other scan has no `dependencyScan` key.
- Once decided, the template refresh holds the choice: in a repository where the harness installs no scan it neither re-adds the scan's files nor rewrites the ones that are there.
- An agent that reads `sf update` or `sf status` and sees a scan with no recorded choice asks the developer once, then runs the command the developer picks. The commands that record the choice are the
  developer's: a delegated agent is refused them.

The commands, the flags and what is removable are in [`sf security scan`](./sf-security.md#sf-security-scan); the detection and the rules are in
[Dependency security](/guide/dependency-security#a-project-that-already-has-a-scan).

### Codex instruction limit

Codex loads the `AGENTS.md` of every directory from the Git root down to where it starts, and stops adding files once the combined size reaches `project_doc_max_bytes`, 32 KiB by default. What it cuts
is the end, where the workflow, delegation and worktree rules are. Once a monorepo has moved to `AGENTS.md`, the root file plus an app's (`apps/api/AGENTS.md`, `apps/web/AGENTS.md`) can be over that
limit.

When the project declares the `codex` agent and one of those chains is over the limit, the agent-instruction refresh that `sf update` runs (as do `sf agents refresh` and `sf agents enable codex`) sets
`project_doc_max_bytes` in `.codex/config.toml` to the longest chain plus a quarter, rounded up to 16 KiB (a 37 KB chain gives 49152).

| Situation                                                         | Result                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| No `.codex/config.toml`.                                          | It is created with the key alone, under a comment that says why.                                 |
| The file exists without the key.                                  | The key is added to the root table, before the first `[table]`; every other line stays as it is. |
| The file sets a smaller value.                                    | Only that value is replaced; the rest of the line, its comment included, stays.                  |
| The file sets a value that already covers the longest chain.      | Nothing is written. The value is never lowered.                                                  |
| The value is not a plain integer, or the file is a symbolic link. | It is left as it is and a warning says so.                                                       |
| Codex is not declared, or every chain fits.                       | Nothing is written.                                                                              |

`sf update --dry-run` announces it under `codexInstructionLimit` in the report (file, current and new value, the directory and its size), measuring the `AGENTS.md` files as the update will leave them,
including the pending CLAUDE.md → AGENTS.md move. Codex reads a project's `.codex/config.toml` only once you trust the project; `sf status` then reports `codexInstructionSize` as `ok`.

No module version is bumped for this: the key is written by the agent-instruction refresh that runs on every update, like `.codex/hooks.json`, not by an installer's file set. The instructions are not
made shorter here; that work is tracked separately.

## Add capabilities after creation

Interactive module selection:

```bash
sf update
```

Scripted preview and apply:

```bash
sf update --dry-run --json --add-modules email,analytics
sf update --non-interactive --add-modules email,analytics
```

Available choices depend on what the manifest already contains. The catalogue includes email, storage, analytics, PWA, SRS, supported tool skills, and the harness compatibility spelling used by stack
projects. Re-requesting an installed module is skipped.

### Converge to the full profile

V1 profile transitions are additive:

| Current profile             | `--target-profile full`                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `harness`                   | Plans and adds a monorepo or multirepo technical stack when every candidate path is absent or byte-identical. |
| `stack`                     | Adds the managed development harness. `--add-modules harness` is the compatibility spelling.                  |
| `full`                      | Succeeds as a no-op.                                                                                          |
| multirepo `projection`      | Stops and directs the transition to the root coordinator.                                                     |
| `unknown` or `inconsistent` | Stops with manifest remediation.                                                                              |

It does not remove modules, split or combine repositories, convert monorepo↔multirepo, or transition away from `full`.

```bash
sf status --json --no-network
sf update --target-profile full --dry-run --json
sf update --target-profile full
```

For a non-interactive harness → full transition, provide every required technical choice:

```bash
sf update --non-interactive \
  --target-profile full \
  --structure monorepo \
  --db-setup manual \
  --db-type postgresql \
  --email-service none \
  --s3-setup manual \
  --no-analytics \
  --pwa
```

An unmanaged collision at a generated technical path blocks the entire initial stack addition; conflict strategies cannot force that adoption. Profile-transition execution requires macOS, Linux, or
WSL in V1. Native Windows stops before mutation.

## Adopt a verified beta project

A project generated before manifests cannot use the normal lifecycle until it has a trustworthy baseline. V1 supports only the verified multirepo output of the published `saasfoundry-cli@1.0.0-beta`
package.

Preview and capture the fingerprint:

```bash
sf update --adopt-legacy --dry-run --json \
  --project-name my-app \
  --main-branch main
```

Apply exactly that reviewed plan:

```bash
sf update --adopt-legacy \
  --project-name my-app \
  --main-branch main \
  --adopt-plan <fingerprint>
```

Adoption verifies the historical layout and inspected bytes, then writes only `.saasfoundry.json`. It never replaces an existing manifest. Any inspected change invalidates the fingerprint. Adoption
flags cannot be mixed with module, workflow, stack, SRS, or credential options; run a normal update afterwards.

The published beta did not generate monorepos, so synthetic or reconstructed beta monorepo layouts are not eligible.

## Automation and secrets

Keep credentials out of generated planner commands and shell history. Apply-time environment variables include:

| Secret              | Environment variable            |
| ------------------- | ------------------------------- |
| Database password   | `SF_UPDATE_DB_PASSWORD`         |
| MailerSend API key  | `SF_UPDATE_MAILERSEND_API_KEY`  |
| S3 access key       | `SF_UPDATE_S3_ACCESS_KEY`       |
| S3 secret key       | `SF_UPDATE_S3_SECRET_KEY`       |
| Context7 API key    | `SF_UPDATE_CONTEXT7_API_KEY`    |
| Atlassian API token | `SF_UPDATE_ATLASSIAN_API_TOKEN` |
| Notion API token    | `SF_UPDATE_NOTION_API_TOKEN`    |
| Figma API token     | `SF_UPDATE_FIGMA_API_TOKEN`     |

Example:

```bash
SF_UPDATE_MAILERSEND_API_KEY="$MAILERSEND_KEY" \
  sf update --non-interactive \
  --add-modules email \
  --accept-template-updates
```

## Recovery checklist

Before applying a substantial update:

```bash
git status
sf status --agent-friendly --no-network
sf update --dry-run --json > saasfoundry-update-plan.json
```

Then:

1. Commit or otherwise back up the current tree.
2. Review the report and resolve blockers.
3. Apply with the default `save-new` strategy unless overwrite is intentional.
4. Inspect `git diff` and every `.saasfoundry.new` sidecar.
5. Merge or discard sidecars deliberately, then remove them.
6. If the update changed pinned versions and you did not let it resolve the lockfile, resolve it again (see [Pinned versions and the lockfile](#pinned-versions-and-the-lockfile)), then run the
   `prisma generate` it printed when it moved the Prisma pin (see [The Prisma client follows the Prisma pin](#the-prisma-client-follows-the-prisma-pin)) and the `npm run codegen` it printed when it
   changed the API client codegen (see [The API client follows its codegen](#the-api-client-follows-its-codegen)).
7. Run the generated project's build, lint, tests, and any required database procedure.
8. Commit the updated files, `package-lock.json`, the regenerated Prisma and API clients and `.saasfoundry.json` together.

If the command fails, read its recovery message and rerun the same lifecycle command after correcting the reported cause. Do not delete transition journals or rewrite ownership hashes manually.

## Options

| Flag                                                                | Description                                                                      | Default    |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------- |
| `--non-interactive`                                                 | Fail if required values are missing instead of prompting.                        | -          |
| `--dry-run`                                                         | Preview without writing files or running installers.                             | -          |
| `--json`                                                            | With `--dry-run`, emit one versioned JSON object on stdout.                      | -          |
| `--target-profile <profile>`                                        | Add the missing capability to reach `full`; V1 supports `full` only.             | -          |
| `--project-description <text>`                                      | Description used when a harness project adds the technical stack.                | derived    |
| `--structure <structure>`                                           | `monorepo` or `multirepo` for harness → full.                                    | -          |
| `--db-setup <setup>`                                                | `docker`, `credentials`, or `manual`.                                            | -          |
| `--db-type <type>`                                                  | `postgresql` or `sql`.                                                           | -          |
| `--db-host`, `--db-port`, `--db-user`, `--db-password`, `--db-name` | Database choices for credential-based setup.                                     | -          |
| `--api-port`, `--web-port`                                          | Explicit API and web host ports.                                                 | automatic  |
| `--email-service <service>`                                         | `none` or `mailersend`.                                                          | -          |
| `--analytics` / `--no-analytics`                                    | Include or omit analytics in a new stack.                                        | -          |
| `--pwa` / `--no-pwa`                                                | Include or omit PWA support.                                                     | -          |
| `--accept-template-updates`                                         | Apply non-conflicting template updates without prompting.                        | -          |
| `--conflict-strategy <strategy>`                                    | `keep`, `replace`, or `save-new`.                                                | `save-new` |
| `--add-modules <modules>`                                           | Comma-separated modules to add.                                                  | -          |
| `--workflow <preset>` / `--no-workflow`                             | Configure `solo`, `saasfoundry`, `none`, or no workflow when adding the harness. | -          |
| `--adopt-legacy`                                                    | Inspect or adopt verified beta multirepo output.                                 | -          |
| `--adopt-plan <fingerprint>`                                        | Apply the exact reviewed legacy-adoption plan.                                   | -          |
| `--project-name <name>`                                             | Original generated name used for legacy verification.                            | directory  |
| `--main-branch <branch>`                                            | Shared legacy branch when it cannot be proven automatically.                     | detected   |
| `--s3-setup <setup>`                                                | Storage setup for a transition or applicable module addition.                    | -          |
| `--srs-backend <backend>`                                           | SRS backend when adding SRS; V1 supports `notion`.                               | -          |
| `--srs-parent-page-input <url>`                                     | SRS root page URL or ID.                                                         | -          |

Credential and integration-specific flags are available for enabled modules. Use `sf update --help` for the exhaustive current surface.

## Continue the lifecycle

- [Understand the complete update model](/guide/updating-projects)
- [Inspect project status](/cli/sf-status)
- [Compare monorepo and multirepo](/guide/monorepo-vs-multirepo)
- [Review the SRS lifecycle](/srs/lifecycle)
