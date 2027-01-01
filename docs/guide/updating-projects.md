# Updating Projects

`sf update` is how a project you generated weeks or months ago stays in sync with SaaSFoundryAI as the platform evolves. It propagates new templates, scripts, and skill bundles — without overwriting
the changes you have made to your code.

This page explains **what `sf update` does, what it does not touch, and how to resolve conflicts when they occur**.

## What `sf update` actually does

`sf update` runs three independent flows in one command:

1. **Template update** — detects that the CLI has a newer version than your project's manifest (`.saasfoundry.json`) and propagates scaffold evolutions (e.g. a new skill file, an improved NestJS
   config, a security fix in a generated middleware).
2. **Module addition** — lets you add modules that weren't installed at generation time (email, storage, analytics, optional skills). This flow is independent of the version check and runs every time.
3. **Managed capability transition** — adds the missing technical stack or collaboration harness so an eligible managed project reaches the `full` profile.

All flows are driven by the manifest and the canonical capability classification, never by guessing from `modules.harness` alone. A **multirepo** project created by the verified
`saasfoundry-cli@1.0.0-beta` release can first create that manifest through the explicit legacy-adoption flow below. The published beta disabled monorepo generation, so there is no authentic beta
monorepo layout to adopt. Other projects without a manifest are refused.

Two more things happen on every run, whatever the version check says. Pending **module migrations** bring an installed harness to the current layout, and `.claude/settings.json` is **kept current**:
the delegation capture hooks and the permission rules are merged into it, your own keys, hooks and rules stay, and a file that cannot be merged in place (a link, text that is not JSON) gets a
`.saasfoundry.new` proposal instead of an edit. `sf agents refresh` is no longer required after an update for that. See
[Delegation capture and permissions](/cli/sf-update#delegation-capture-and-permissions-harness-v5).

The same goes for the **dependency scan declaration**: when the harness's scan is installed, `sf update` records it in `security.scan` of the manifest and in `ci.security` of an existing
`.molten/project.json`, and never overwrites a different declaration without asking. See [Declaring the scan](/cli/sf-update#declaring-the-scan).

## Adopt a project created before manifest support

Legacy adoption is separate from updating templates or adding modules. It supports only the integrity-pinned multirepo output of the published `saasfoundry-cli@1.0.0-beta` package. It does not infer
that an arbitrary NestJS/React repository came from SaaSFoundryAI, and it does not accept reconstructed or synthetic monorepo layouts. Start with a read-only, release-specific inspection:

```bash
sf update --adopt-legacy --dry-run --json \
  --project-name my-app \
  --main-branch main
```

The report verifies the complete historical API/web file inventory against the integrity-pinned npm release, requires the critical signatures plus at least 90% of eligible template files to match,
classifies the remaining customized files as user-owned, and returns a `fingerprint`. The fingerprint covers every inspected file, including user-owned files, so an edit between preview and apply
invalidates the plan. Apply only that reviewed plan:

```bash
sf update --adopt-legacy \
  --project-name my-app \
  --main-branch main \
  --adopt-plan <fingerprint>
```

This command creates only `.saasfoundry.json`. It never replaces an existing manifest and it refuses missing historical paths, insufficient release matches, changed critical signatures, links, hard
links, special files, case collisions, or a different plan fingerprint. Run a normal `sf update --dry-run --json` afterwards to review template changes and optional modules. Adoption flags cannot be
mixed with module, workflow, technical-stack, SRS, or credential options; adopt first and update in a second command. The adopted manifest records a pending initial refresh, so this comparison still
runs when the historical package version and the current CLI version happen to have the same text. That marker is cleared only after the refresh completes without unresolved conflicts.

## Promote an existing managed project to full

Start with the canonical status report, then preview the transition:

```bash
sf status --json --no-network
sf update --target-profile full --dry-run --json
```

- A `harness` project plans a technical stack. Interactive mode collects the topology and technical choices, then explains that the resulting profile will be `full` before one confirmation.
- A `stack` project adds the managed collaboration harness. `sf update --add-modules harness` remains compatible and reaches the same result through the same capability decision.
- A `full` project is already complete, so the request is a no-op.
- A multirepo child `projection` delegates technical profile transitions to the root coordinator project.
- An `unknown` or `inconsistent` project is left unchanged until the reported manifest remediation is applied.

The technical-stack plan is atomic. Any unmanaged file at a generated path, unsafe link or special file, case collision, or file/directory conflict blocks the entire transition. `replace`, `force`,
and `.saasfoundry.new` sidecars cannot override this initial-adoption guard. A blocked JSON report says `"mutated": false`, lists the paths, and gives executable remediation.

Byte-identical files that already existed remain user-owned and are recorded in `unmanagedPaths`; later module additions and template refreshes do not absorb them into SaaSFoundry ownership.
SaaSFoundry commands coordinate through one project lock. Avoid running another local tool that renames or replaces project paths while a profile transition is applying.

### Managed project, external product, or POC?

- **Managed harness project with no product stack at the candidate paths:** preview `sf update --target-profile full`.
- **External repository whose existing application remains the product:** install or retain the `harness` profile. The transition does not merge an arbitrary application, dependency tree, database, or
  runtime data into the generated stack.
- **Throwaway POC to rebuild:** use the POC intake and approved preservation flow, move the experiment under `POC/`, then create a clean `full` project beside it. Never run `sf new --profile full`
  inside the POC directory.

The V1 transition runs on macOS, Linux, and Windows through WSL. Native Windows execution is rejected before mutation.

## The three-way merge

The template update is the non-trivial part. SaaSFoundryAI treats your project as a three-way merge:

| Input       | What it is                                                                  | Where it comes from                       |
| ----------- | --------------------------------------------------------------------------- | ----------------------------------------- |
| **base**    | The hash of each file **as originally generated** by the old CLI version    | `.saasfoundry.json` → `fileHashes`        |
| **current** | The hash of the file **right now** in your project                          | Computed on the fly when `sf update` runs |
| **target**  | The hash of the file **as the new CLI would generate it** for your manifest | Regenerated into a temp directory         |

For each file, the comparison produces one of four actions:

| Condition                                      | Action       | What happens                                                         |
| ---------------------------------------------- | ------------ | -------------------------------------------------------------------- |
| `base == target`                               | **noop**     | Template hasn't changed. Nothing to do.                              |
| `base != target` AND `current == base`         | **update**   | Template evolved, you never touched the file → auto-apply.           |
| `base != target` AND `current != base, target` | **conflict** | Template evolved AND you modified the file → conflict strategy.      |
| `!base` AND `target` AND `!current`            | **add**      | New file in the template, you don't have it → copy in.               |
| `!base` AND `target` AND `current != target`   | **conflict** | A user-owned file already occupies the new template path.            |
| `base` AND `!target` AND `current == base`     | **remove**   | Template removed the file, you didn't touch it → removed and listed. |

The manifest does not record every answer `sf new` rendered into a file, so the target is rendered with values read back from your project: the package description and repository URLs from each
`package.json`; the MailerSend sender from the deployment workflow (then the API's `.env.test` and `.env`); the Docker database credentials and the Docker bucket from `docker-compose.dev-services.yml`
(then the API's `.env`). A template that did not change therefore yields no update and no conflict. Up to 1.1.0, `sf update` rendered the sender with placeholders (`noreply@example.com`, `App`) and
recorded that render as the baseline. On such a project, a workflow that still carries the placeholders gets its sender back from the `.env.test` or the `.env`, and a workflow you edited is not
reported as a conflict.

### Why this matters

The merge is conservative by design:

- **Your edits are never overwritten silently.** If the hash of a file no longer matches `base`, it is treated as "user-modified" and will never be auto-updated.
- **New files never clobber your files.** An `add` action only fires when the file is absent in your project. A same-name user file is reported as a conflict and follows the selected conflict
  strategy.
- **Only untouched obsolete files are removed.** A file the new CLI no longer generates is removed when its content still matches what SaaSFoundryAI generated, and the plan, the dry-run report and the
  summary list it. A file you modified is never removed: it becomes yours. An obsolete configuration file is not inert — a kept Tailwind 3 `postcss.config.js` breaks the build once `autoprefixer`
  leaves the dependencies — which is why it is not kept.

## Conflict strategies

When a conflict is detected (both you and the template modified the same file), `sf update` follows the `--conflict-strategy` flag. There are three options:

| Strategy             | Behavior                                                                             | When to use                                                      |
| -------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `save-new` (default) | Writes the new template version to `<file>.saasfoundry.new`. Your file is untouched. | Safe default. You review the sidecar and merge manually.         |
| `keep`               | Leaves your file as-is. No sidecar, no diff.                                         | When you're confident your local edits are the source of truth.  |
| `replace`            | Overwrites your file with the template version. **Destructive.**                     | Only when you deliberately want to reset a file to the template. |

::: warning `replace` is destructive

The `replace` strategy writes the template version directly over your file. There is no `.bak` and no undo — your changes are lost. Use it only in scripted contexts where you have just committed.

:::

## Dry-run before you apply

Use `--dry-run --json` to receive one versioned JSON object without touching any project or external resource:

```bash
sf update --dry-run --json --add-modules email
```

Human-readable diagnostics go to stderr; stdout remains parseable. For example, a profile-transition report includes:

```json
{
  "version": 1,
  "mutated": false,
  "profileTransition": {
    "targetProfile": "full",
    "currentCapabilities": {
      "technicalStack": "absent",
      "collaborationHarness": "managed",
      "effectiveProfile": "harness"
    },
    "status": "ready",
    "plan": {
      "version": 1,
      "mutated": false,
      "topology": "monorepo",
      "canApply": true
    }
  }
}
```

Pair this with `sf update --dry-run --json > report.json` in CI to surface upcoming changes before they reach the working branch.

The report lists every file the real update writes: the template and harness refreshes (`templateUpdate`, `harnessRefresh`), the agent instructions (`agentInstructions`: the generated region of
`AGENTS.md`, `.claude/rules/`, `.agents/skills/`, the tier agents and `.codex/hooks.json`), `.claude/settings.json` (`harnessSettings`), `.codex/config.toml` (`codexInstructionLimit`) and the manifest
(`manifestWrites`, which also lists a `.molten/project.json` whose `ci.security` would be written). See [`sf update`](../cli/sf-update.md#every-file-the-update-writes).

## Adding modules post-generation

The second flow is independent of the template update. Modules you skipped at `sf new` stay available forever — `sf update` detects them and offers to install:

```bash
# Interactive (menu driven)
sf update

# Scripted
sf update --non-interactive \
  --add-modules email,storage \
  --mailersend-api-key $MAILERSEND_KEY \
  --s3-setup docker
```

The `--add-modules` flag accepts a comma-separated list:

- `email` — MailerSend transactional mail, with a local Mailpit inbox for development (`ports.mail`, `MAIL_CATCHER_URL`); a project generated before the inbox existed gets it from `sf update`, see
  [Projects created before the mail catcher](/modules/email#projects-created-before-the-mail-catcher)
- `storage` — S3-compatible object storage (Docker MinIO or external credentials)
- `analytics` — Umami self-hosted analytics
- `pwa` — installable web app support, icons, manifest, and service worker
- `harness` — collaboration skills and process; scripted installs can select `--workflow solo|saasfoundry|none`
- `srs` — Software Requirements Specifications (Notion backend today ; Confluence + local-markdown on the roadmap)
- `sf-skill-context7` — Context7 library docs skill
- `sf-skill-atlassian` — Jira / Confluence skill
- `sf-skill-notion` — Notion skill
- `sf-skill-figma` — Figma skill

Stack modules are prepared in an isolated staging directory before any project file is changed. If `keep` or `save-new` leaves even one collision unresolved, SaaSFoundry keeps the module absent from
the manifest and skips dependency installation. Resolve the listed paths (or intentionally rerun with `--conflict-strategy replace`), then rerun `sf update`; the already-applied non-conflicting files
are detected as current target content and are not duplicated.

Each module has its own credential flags. See [`sf update`](/cli/sf-update) for the full option table.

## Enable SRS on an existing project

The [SRS module](/modules/srs) ships a pluggable specifications system with a Notion backend (V1). Enabling it on a project that was generated without SRS uses the same module-addition flow as any
other optional feature :

For scripted setup, load `SF_UPDATE_NOTION_API_TOKEN` into the shell environment from your secret manager. Do not put the token in the command or an assistant transcript.

```bash
# Interactive (menu picks 'srs' from the module list)
sf update

# Scripted
sf update --non-interactive \
  --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/your-workspace/SRS-root-abc123"
```

What the installer does :

1. Installs the `sf-srs` skill under `.claude/skills/sf-srs/` (templates, scripts, dispatcher, and the `reference/` files `SKILL.md` points to)
2. Installs `sf-tool-notion` if not already present (the SRS V1 backend)
3. Bootstraps the Epic root page on Notion via `adapter.init()` — sharing the parent page with the Notion integration is a prerequisite
4. Writes `tools.srs.*` into `.saasfoundry.json` (enabled, backend, rootPage)

### Ingesting existing notes (one-shot)

If your team already has free-form spec notes on Notion that you want to bootstrap the SRS from, point the CLI at them :

```bash
sf update --non-interactive \
  --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/your-workspace/SRS-root" \
  --srs-ingest-enable \
  --srs-ingest-parent-input "https://www.notion.so/your-workspace/Legacy-notes"
```

This sets `tools.srs.pendingIngestion` in the manifest. The flag is ephemeral — on the next supported coding-agent session, `sf-srs` drives a conversational loop to pick which legacy pages to draft
into structured Epic / FR specs, then clears the flag after `srs-cli.sh write` succeeds.

See the [SRS walkthrough](/srs/walkthrough) for a complete end-to-end tutorial.

## Typical upgrade recipe

A safe, reproducible recipe for an existing project:

```bash
# 1. Make sure your tree is clean and a backup branch exists
git status
git checkout -b backup/pre-sf-update
git checkout -

# 2. Upgrade the CLI
npm install -g saasfoundryai-cli@latest

# 3. Preview what would change
sf update --dry-run --json

# 4. Apply (save-new strategy so conflicts land in sidecar files)
sf update --accept-template-updates

# 5. Review sidecars
git status    # .saasfoundry.new files should appear for conflicts
find . -name "*.saasfoundry.new"

# 6. Merge each sidecar by hand, then remove it
# (diff tool of choice against the original file)
rm **/*.saasfoundry.new

# 7. If the update changed pinned versions and you did not let it resolve the lockfile
rm -rf node_modules package-lock.json && npm install
npm ls @nestjs/common @nestjs/core react react-dom @types/react @types/react-dom @prisma/client prisma --all
# ...and it moved the Prisma pin: regenerate the client the API commits (multirepo: from the API app)
cd apps/api && npx prisma generate && cd -
# ...and it changed the API client codegen (monorepo): regenerate the client codegen:check compares
npm run codegen

# 8. Re-run tests and commit
npm test
git add -A && git commit -m "chore: sf update $(sf --version)"
```

The `.saasfoundry.json` manifest is rewritten at the end of every applied `sf update`, conflicts included, so the next run starts from a fresh `base`. A conflicted file takes the template version it
was offered as its new `base`: merging (or discarding) the `.saasfoundry.new` sidecar is the whole resolution, the next run on the same templates reports nothing, and only a later template change to
that file raises a new conflict.

## Follow release candidates (the next channel)

Before a public release, its release candidates (`X.Y.Z-N`, the first of 1.6.0 being `1.6.0-1`) are published to npm under the `next` dist-tag, never under `latest`. Moving a project onto one is the
usual upgrade path with another tag:

```bash
npm install -D saasfoundryai-cli@next    # or: npm install -g saasfoundryai-cli@next
sf update --dry-run --json
sf update --accept-template-updates
```

`sf update` needs no other change: it compares the version in the manifest with the version of the CLI, and records the candidate's version when it applies. `sf status` then reports the channel the
CLI follows, on its `cli` line (`cli: 1.6.0-1 (package, next channel)`) and as `cli.release.channel` in `--json`. When the network may be used (not under `--no-network`, so not in the session-start
report), its `cliRelease` check also reads the dist-tags of the public npm registry and says when a newer candidate is out, or when the public release of that version is. It installs nothing: moving
is your decision.

**What a candidate guarantees.** It was cut from its `rc-X.Y.Z` branch, it passed the exhaustive test lane on its own tag, and it was published from CI after a maintainer approved it, with provenance.
The migrations it ships are frozen as a release's are: a later candidate or the public release does not rewrite one. It does not promise that every ticket of the milestone is in it, nor that a later
candidate behaves like it: a candidate is a preview, not a supported release.

**Leaving the channel.** Once the public release is out, `sf status` says so. Install it and update again:

```bash
npm install -D saasfoundryai-cli@latest    # or: npm install -g saasfoundryai-cli@latest
sf update
```

`next` stays on the last candidate after the public release: only `sf status` tells you. Going back to a public version older than the candidate that last updated the project is not supported: the
`cliVersion` check warns that the CLI is older than the project. `npm install -D saasfoundryai-cli@next` saves a caret range such as `^1.6.0-1`, which `npm update` moves to the public `1.6.0`, and to
later candidates of 1.6.0 until then.

## What `sf update` does NOT do

Be clear about the boundaries:

- **It does not run `npm install` or `prisma generate` for you, with one exception.** Module addition flows may install dependencies. A template update that changes pinned versions in a `package.json`
  resolved by a `package-lock.json` offers, on an interactive run, to resolve that lockfile again, then reports the frameworks installed twice; a `--non-interactive` run prints the command instead. A
  plain `npm install` would keep the previous versions beside the new ones (see [Pinned versions and the lockfile](/cli/sf-update#pinned-versions-and-the-lockfile)). When that update moves the Prisma
  pin of the API, the resolve you accept is followed by `npx prisma generate` in the API, so the committed client carries the new version; without the resolve (`--non-interactive`, answered no,
  failed), the command is printed among the steps instead (see [The Prisma client follows the Prisma pin](/cli/sf-update#the-prisma-client-follows-the-prisma-pin)). Any other change to the Prisma
  schema: run `prisma generate` yourself after reviewing the diff. The API client a monorepo commits follows the same rule: when the update moves the orval or prettier pin, or rewrites
  `orval.config.ts` or the mutator, `npm run codegen` runs after the resolve (at once when no pin moved), or is printed among the steps, so the project's `codegen:check` accepts the first commit (see
  [The API client follows its codegen](/cli/sf-update#the-api-client-follows-its-codegen)).
- **It does not migrate your database.** Prisma schema changes in the template are propagated as files only. You run `npx prisma db push` (schema sync) or `npm run db:setup:dev` (full rebuild +
  re-seed, destructive) separately.
- **It does not touch your git history.** No commits are created. The tree is left dirty for you to review and commit.
- **It does not upgrade your installed npm packages on its own.** `package.json` is three-way merged like any other file; `package-lock.json` is not a template. If the template bumps a dependency,
  you'll see it as an `update` or `conflict` on `package.json`, and the lockfile is resolved again only when you accept it (above).

## Troubleshooting

### "Your project was generated with SaaSFoundryAI v{X} (before hash tracking)"

Projects generated with early SaaSFoundryAI versions don't have `fileHashes` in their manifest. Template updates are skipped — only the module addition flow runs. To opt back in, regenerate
`fileHashes` by running `sf new` into a temp directory with the same options, copying the `fileHashes` block over, and committing.

### All my files show up as conflicts

You probably ran a global formatter (Prettier, ESLint `--fix`) after generation. Your current hashes no longer match `base`, so every file looks user-modified.

Workarounds:

- Run `sf update --conflict-strategy replace` on a clean branch if you're confident your local edits were formatting only.
- Or: regenerate `fileHashes` by re-running `sf new` with the same options in a temp dir and copying the hashes over.

### The new CLI removed a file I didn't touch

`sf update` removes an obsolete template file only when its content still matches what SaaSFoundryAI generated, and lists it in the summary. If you still need it, restore it from git and commit it as
your own:

```bash
git checkout HEAD -- path/to/removed-file.ts
```

### My CLAUDE.md is gone

Since harness v4, `AGENTS.md` is the instruction file every agent reads, Claude Code included. `sf update` moved each section of `CLAUDE.md` into `AGENTS.md` before removing it, and kept any edited
copy of a generated section under **Kept from CLAUDE.md for review**. Compare with `git show HEAD:CLAUDE.md`; [the move](/cli/sf-update#claude-md-moves-to-agents-md-harness-v4) lists what goes where.
If your own `AGENTS.md` already existed, look for `AGENTS.md.saasfoundry.new` instead: `CLAUDE.md` stays until you merge it. A moved section that named a `CLAUDE.md` the move deleted
(`apps/api/CLAUDE.md`, a tree line) now names the `AGENTS.md` beside it. Release 1.1.0 left those references as they were: `sf status` lists them under `instructionReferences`, and you point each one
at the `AGENTS.md` that replaced the file.

### Where are the tests for this merge?

- `src/__tests__/integration/commands/update.spec.ts`
- `src/__tests__/integration/commands/update.non-interactive.spec.ts`
- `src/__tests__/e2e/update-command.spec.ts`

Together they cover dry-run, conflict strategies, module addition, and the non-interactive path.

## See also

- [`sf update` CLI reference](/cli/sf-update) — full flag table and examples
- [Module System](/guide/module-system) — what each module installs
- [Project Structure](/guide/project-structure) — the directories `sf update` writes into
