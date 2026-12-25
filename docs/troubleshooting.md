# Troubleshooting

The most common errors people hit when using SaaSFoundryAI, with the cause and the fix. If you do not find your symptom here, open an issue at
[`github.com/DiamondForgeFr/SaasFoundryAI/issues`](https://github.com/DiamondForgeFr/SaasFoundryAI/issues).

::: tip Self-diagnose first

Run `sf status --no-network` inside your project. It dumps the manifest, the installed modules, and the precondition checks the CLI runs before any command. Most of the errors below surface there
first.

:::

## `docker compose up` says "network saasfoundry-network not found"

**Symptom**

```
ERROR: Network saasfoundry-network declared as external, but could not be found.
```

**Cause** — Generated projects join an external Docker network so the API, the database, and (optionally) MinIO can talk to each other. The network is created once on your machine, not by the compose
file.

**Fix**

```bash
docker network create saasfoundry-network
docker compose up
```

You only have to do this once per machine. The network persists across reboots.

## `npm install` rejects the Node or npm version

**Symptom**

```
npm warn EBADENGINE Unsupported engine {
  package: 'saasfoundryai-cli',
  required: { node: '>=22.0.0', npm: '>=10.0.0' }
}
```

…or a generated project's TypeScript build fails with `Cannot find name 'using'` or similar modern-syntax errors.

**Cause** — The CLI repository and generated applications do not currently target the same exact runtime:

- the CLI requires Node `>=22.0.0` and npm `>=10.0.0`; its `.nvmrc` currently pins Node `22.15.0`;
- generated applications target Node `24.19.0` because they require npm 11.

Always use the `.nvmrc` in the repository you are working in.

**Fix**

```bash
nvm install
nvm use
node --version
npm --version
```

If you cannot move off an older Node version, you can set `nvmrc` per project, but the build will keep refusing — there is no compatibility shim.

## A commit hook fails with `EBADDEVENGINES`

**Symptom** — `git commit` from a GUI client or a coding agent fails in a generated project, while the same commands pass in your terminal:

```
npm error EBADDEVENGINES Invalid semver version ">=11.0.0" does not match "10.9.2" for "packageManager"
husky - pre-commit script failed (code 1)
```

**Cause** — Git runs the hooks with the `PATH` of the process that commits. A GUI client or an agent's non-login shell often has the machine's default Node first (Node 22 with npm 10), not the Node 24
that `.nvmrc` names.

**Fix** — Since 1.4.0, every hook sources `.husky/project-node.sh` first. When the Node on `PATH` is older than the major version `.nvmrc` names, it puts the nvm-installed version first on `PATH` (the
exact one, otherwise the most recent of the same major). When nvm has none, the hook stops and prints the Node it runs under, the one `.nvmrc` asks for and what to do:

```bash
nvm install    # in the project root: installs the version .nvmrc names
```

With another version manager, put that Node first on the `PATH` the commit runs with. Never commit with `--no-verify` to get past it. A project generated before 1.4.0 receives the helper with
`sf update`.

## A commit hook fails, or does not run, in a new worktree

**Symptom** — In a worktree opened for a ticket (`git worktree add`, or a coding agent's own worktree), the first `git commit` fails on a missing package (`eslint-plugin-prettier`, the commitlint
CLI), or goes through without any hook running.

**Cause** — A worktree checks out the tracked files only, so it has no `node_modules`. The hooks then miss their tools, or find some of them in a parent folder's `node_modules` and fail on the first
one that is not there. Under husky 9, the hook dispatcher (`.husky/_`) is created by the install too, so a worktree that never installed runs no hook at all.

**Fix** — Install the dependencies in the worktree before its first commit:

```bash
npm ci    # in the worktree: about 5 seconds and 230 MB from a warm npm cache for this CLI
```

Since 1.4.0, `.husky/project-node.sh` stops a hook that runs in a checkout whose `package.json` declares dependencies but holds no `node_modules`, and names this command. Sharing the primary
checkout's `node_modules` with a link is not recommended: the worktree's lockfile can differ from the primary checkout's, and an install in either one changes the dependencies of the other.

## `.saasfoundry.json` is invalid (ajv error on every command)

**Symptom**

```
✗ Manifest .saasfoundry.json failed schema validation
  /modules/email — must be one of: { "provider": "mailersend", … }, "none"
```

**Cause** — Every CLI invocation validates `.saasfoundry.json` against the JSON Schema in `schemas/saasfoundry-manifest.schema.json` using ajv. A typo in a key, a stale shape, or a hand-edited value
that no longer matches the current schema all surface here.

**Fix**

1. Read the path the validator points at (e.g. `/modules/email`). That is the field at fault.
2. Open the manifest and compare against the schema. The schema is shipped with the CLI and also published online — your editor can reference `$schema`:
   ```jsonc
   {
     "$schema": "https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/develop/schemas/saasfoundry-manifest.schema.json",
     ...
   }
   ```
3. If the manifest looks correct but is from an older CLI version, run `sf update` — it will run any pending manifest migrations.

The validator never auto-fixes; it only points at the broken field.

## `sf update` keeps creating `*.saasfoundry.new` sidecars

**Symptom** — After `sf update`, you find files like `apps/api/src/modules/email/services/email.service.ts.saasfoundry.new` next to your real files, and the CLI says:

```
⚠ Conflict: file modified locally and in template — wrote new version to <path>.saasfoundry.new
```

**Cause** — The migration framework writes a sidecar instead of overwriting whenever both the user and the template have changed the same file. This is the safe behaviour: your edits are never
silently overwritten.

**Fix**

1. Open both files side by side (`diff <file> <file>.saasfoundry.new`).
2. Take whichever lines you want from the new template, into your real file.
3. Delete the sidecar (`rm <file>.saasfoundry.new`).

The next `sf update` will not re-create the sidecar unless the template changes again.

## Two `sf update` previews of the same version disagree

**Symptom** — `npx saasfoundryai-cli@<version> update --dry-run` plans different files for the same commit of your project on two machines, or under two Node versions.

**Cause** — npm 10's `npx` runs a globally installed package that satisfies the requested version instead of the published one. A development checkout linked with `npm link` carries the number of the
last release, so it satisfies `@<version>`, and its unreleased templates are used. npm 11 runs the downloaded package.

**Fix**

1. Run `sf --version`. A checkout names itself — `1.0.0 (development checkout: <path> @ <commit>)` — and so do the `sf update` header and the `cliChannel` field of the `--dry-run --json` report.
2. To use the published package, find the link with `npm ls -g --depth=0`, remove it with `npm rm -g <name>`, and run the command again.

## The web dev server says `shared-config` "does not provide an export named …"

**Symptom** — In a monorepo, `npm run dev` serves the web app, but a route that imports from `@<project>/shared-config` crashes, and the browser console says:

```
Uncaught SyntaxError: The requested module '/@fs/…/packages/shared-config/dist/index.js' does not provide an export named 'STORAGE_LOGO_ALLOWED_MIMES'
```

`npm run build` works.

**Cause** — `shared-config` is compiled to CommonJS, because the API requires it. Vite's dev server serves a linked workspace package as source instead of bundling it, so the browser receives
`exports.X = …` and `__exportStar(require('./storage'), exports)` and cannot link a named import against it. It fails for every name, including `SHARED_CONFIG_PLACEHOLDER`. The production build is not
affected, because its bundler resolves CommonJS. Projects generated before 1.3.0 have no `exports` map in `packages/shared-config/package.json`.

**Fix**

1. Run `sf update`. The template refresh writes the new `packages/shared-config/package.json` when you have not edited it, and a `.saasfoundry.new` sidecar when you have (see above). No migration is
   involved and nothing else changes.
2. Or add the map to `packages/shared-config/package.json` by hand, next to `main` and `types`, and restart the dev server:
   ```json
   "exports": {
     ".": {
       "types": "./dist/index.d.ts",
       "browser": "./src/index.ts",
       "default": "./dist/index.js"
     },
     "./package.json": "./package.json"
   },
   ```

Vite then reads the TypeScript source of the package, and the API keeps reading `dist/`. Do not work around it with `optimizeDeps.include` in `apps/web/vite.config.ts`: the dev server would keep a
pre-bundled copy of the constants and ignore your edits until it restarts with `--force`. If you already added that workaround, it keeps working after the update, but you can remove it.

## Port already in use (3000 / 5173 / 5435)

**Symptom**

```
Error: listen EADDRINUSE: address already in use 0.0.0.0:3000
```

…or `5173` for the web dev server, or `5435` for the dev database.

**Cause** — Another process (a previous `npm run dev`, a different SaaS project's API, a system service) holds the port.

`sf new` no longer hits this: it picks the next free port for anything it was not told explicitly, and records the choice in `.saasfoundry.json` under `ports`. What is left is a project already
generated on a port that has since been taken by something else.

**Fix**

```bash
# Find the offender
lsof -i :3000          # or :5173, :5435

# Stop it gracefully
kill <pid>

# If it's a docker container
docker ps              # find the container
docker stop <name>
```

To remap the port instead of freeing it, change the `PORT` env var (API), `server.port` in `vite.config.ts` (web), or the `ports` mapping in `docker-compose.db.yml` — and keep `.saasfoundry.json` →
`ports` in step, since `sf update` diffs the regenerated template against it. Both apps log the actual URL on boot — read the line, do not assume the default.

To pin a port at generation time instead, pass `--db-port` / `--api-port` / `--web-port` to `sf new`. Those are honoured or refused, never moved.

## Husky hook failure (commitlint, prettier, eslint)

**Symptom** — Your `git commit` aborts with one of:

```
⧗ input: feat: my feature                           # missing ticket scope
✖ subject may not be empty [subject-empty]
✖ scope may not be empty [scope-empty]
```

…or the staged snapshot fails a read-only formatting check:

```
Code style issues found in the above file(s). Run Prettier with --write to fix.
```

**Cause** — Three Husky hooks gate every commit:

| Hook         | What it checks                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commit-msg` | `commitlint` — `<type>(#<ticket>): <description>` shape, the ticket a number                                                                      |
| `pre-commit` | the workflow branch guard, then `npm run test:staged` — impact-selected, read-only staged validation                                              |
| `pre-push`   | the workflow branch guard on every pushed branch, RC version/tag availability validation and WIP checks; Docker runs explicitly during AI Testing |

**Fix**

- **commitlint failure** — Rewrite the commit message with the right shape: `feat(#317): SRS calibration` etc. The ticket scope is required, and it is a number: `fix(#TBD): …` fails the
  `ticket-reference` rule. Create the ticket first. In a project whose tickets have keys ([`set-ticket-key`](cli/sf-workflow.md#ticket-keys)), the scope is the key, `fix(PROJ-12): …`, and the header
  holds no `#`.
- **`Workflow branch guard (#1232): commit refused on "…"`** (or `push refused`) — The branch is not one the workflow names: `.saasfoundry.json` → `workflow.branchNaming` (`feature/{N}-…`,
  `fix/{N}-…`, `rc-{version}`), the main, working and release branches. Rename it after its ticket, `git branch -m fix/<N>-<description>`. A detached HEAD and a `worktree-agent-<id>` branch commit
  freely and are checked at push: push them to the ticket branch, `git push origin HEAD:fix/<N>-<description>`. For a deliberate one-off branch, the developer sets `SF_WORKFLOW_BYPASS_BRANCH_GUARD=1`
  for one command (see the escape hatches of the [workflow system](guide/workflow-system.md#escape-hatches)).
- **Prettier check failed** — Run `npm run format`, inspect the changes, stage them, and create the commit again. The hook itself never rewrites files.
- **ESLint / TS error** — Read the output, fix the reported line, re-stage, re-commit. `--no-verify` exists but every reviewer will ask why.

## `npm run lint` runs for minutes after an E2E or coverage run

**Symptom** — In a generated app, `npm run lint` sits at 100% CPU for minutes, or `npm run format` rewrites files under `playwright-report/` or `coverage/`.

**Cause** — A Playwright run writes `playwright-report/trace/` (minified trace-viewer bundles, several megabytes each) and `test-results/`; a coverage run writes `coverage/lcov-report/*.js`. Projects
generated by 1.1.0 and earlier did not ignore them, so ESLint and Prettier processed them.

**Fix** — Later versions generate projects that ignore them. In an older project, add the outputs to the global `ignores` entry of each `eslint.config.mjs`:

```js
// apps/web/eslint.config.mjs
ignores: ['dist', 'node_modules', 'src/components/ui/shadcn/**', 'test-results', 'playwright-report', 'blob-report', 'playwright/.cache', 'coverage', '.nyc_output', 'dev-dist']
// apps/api/eslint.config.mjs
ignores: ['node_modules', 'dist', 'build', 'src/generated', 'coverage', 'coverage-e2e', '.nyc_output', 'test-results']
```

Add the same folders, with a trailing `/`, to the `.prettierignore` that `npm run format` reads: the project root's, and in a monorepo `apps/api/.prettierignore` and `apps/web/.prettierignore`, since
each app formats from its own folder.

## "GH not authenticated" / `gh auth status` fails

**Symptom** — `sf workflow`, `sf-workflow/workflow-cli.sh`, `sf-workflow/github-pr-cli.sh`, or `github-projects-cli.sh` print:

```
✗ gh CLI not authenticated. Run: gh auth login
```

**Cause** — The workflow + ticket-tracking layer talks to GitHub Projects through the official `gh` CLI. Without a logged-in session it cannot read your project board.

**Fix**

```bash
gh auth login                   # follow the browser flow
gh auth status                  # confirm "Logged in to github.com"
```

If you already use `gh` for another account, switch with `gh auth switch`. Tokens live under `~/.config/gh/` — do not commit them.

## SRS skill: `srs-cli.sh validate` exits 5

**Symptom**

```
$ .claude/skills/sf-srs/scripts/srs-cli.sh validate
✗ Notion adapter init failed (network or auth)
exit 5
```

**Cause** — The SRS skill talks to Notion's HTTP API through your integration token. Exit 5 means the adapter could not reach the configured page.

**Fix**

1. Check your Notion API token: `cat ~/.claude/credentials/notion/<account>.env` (or wherever `sf skill install` placed it). The value should start with `secret_…` and not be a placeholder.
2. Confirm the parent page in `tools.srs.rootPage.url` is **explicitly shared with the integration** in Notion's UI. Notion's permission model is opt-in — sharing the workspace is not enough.
3. Check outbound HTTPS to `api.notion.com` is allowed. Corporate proxies and VPC egress rules often block this without a clear error.
4. Re-run `sf update` and provide the SRS configuration again if the credentials look right but the stored page id is stale.

The same exit-code table appears in the SRS walkthrough; this entry exists to surface it from the troubleshooting index.

## `npm run test:docker` times out

**Symptom**

```
Lifecycle: new-monorepo-full
============================================================
Lifecycle deadline exceeded after 1800s
```

**Cause** — Each lifecycle performs real generation/update, installs, production builds, API/web boot, browser journeys and PostgreSQL assertions. The lifecycle owns a 30-minute internal budget; CI
allows 40 minutes so teardown and diagnostics can finish. Exact elapsed time is written to the uploaded `lifecycle-timing-*` artifact instead of being maintained as an estimate in documentation.

**Fix**

```bash
# Run the failing scenario in isolation to see the real error
npm run test:docker:scenario -- new-monorepo --depth full

# Inspect the exact normal or exhaustive lane
npm run test:docker:list -- --lane normal

# Pre-warm the npm cache by generating once manually
sf new --project-name warmup --structure monorepo --setup-repo none
cd warmup && npm install && cd .. && rm -rf warmup
```

If a lifecycle consistently times out on a known-good machine, attach its `lifecycle-timing-*` and failure diagnostic artifacts. The stable lanes and declared budgets live in
`tests/docker/ci-lanes.ts`; the runtime implementation lives in `tests/docker/generate-and-build.ts`.

## A lifecycle job is lost with `The runner has received a shutdown signal`

**Symptom** — A `*-full` lifecycle job stops in the middle of a step, usually `web E2E suite in CI mode`, with no failing test:

```text
  > web E2E suite in CI mode
##[error]Process completed with exit code 137.
##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
```

The job then stays in progress and ends cancelled, and no `lifecycle-timing-*` or diagnostics artifact is uploaded.

**Cause** — Either the runner ran out of memory, or it was stopped from outside. The post steps never ran, so the job log is the only evidence: the lifecycle prints an `[sf-memory]` line every 15
seconds (every 5 while memory is tight) with the runner's available memory and swap, memory pressure, the container's usage and `oom_kill` count, and its largest processes.

**Fix** — Read the last `[sf-memory]` lines before the kill. Available memory near zero, swap used up, rising pressure or an `oom_kill` above zero mean memory: report it with those lines. Plenty of
memory and no pressure mean the runner was stopped from outside: rerun the failed jobs. The lifecycle container's memory limit is 2 GiB below the runner's, so a memory blow-up normally fails the lane
with its own report and its artifacts instead; `tests/docker/README.md` ("Memory") describes the evidence.

## Node version mismatch in CI but not locally

**Symptom** — Your local `npm test` is green; the GitHub Actions run reports a TypeScript or build error nobody sees on your machine.

**Cause** — The workflow file at `.github/workflows/ci.yml` pins a Node version. If your `.nvmrc` is ahead of the CI version, you may be using a syntax CI cannot parse.

**Fix**

1. Check `.github/workflows/ci.yml` (and any other workflow) for the `actions/setup-node@…` block.
2. Compare against `.nvmrc`.
3. Bring CI up to your `.nvmrc` (preferred) or downgrade locally to match CI.

The CLI repository uses its Node 22 line in CI. Generated projects use their own Node 24.19 default; do not assume both repositories share one runtime pin.

## "I changed a file in `.claude/skills/<skill>/` and the drift-guard test fails"

**Symptom**

```
FAIL src/__tests__/integration/skill/<name>-drift.spec.ts
  expected file content to be byte-equal between
    scaffolds/skills-templates/<name>/<file>
    .claude/skills/<name>/<file>
```

**Cause** — Skills are dogfooded: the local copy under `.claude/skills/<name>/` is pinned byte-for-byte to the source under `scaffolds/skills-templates/<name>/`. The drift-guard test catches edits
that touch one without the other.

**Fix**

```bash
# Source of truth is the scaffold. Edit there first, then sync:
cp scaffolds/skills-templates/<name>/<file> .claude/skills/<name>/<file>

# Re-run the drift-guard
npx jest src/__tests__/integration/skill/<name>-drift.spec.ts --no-coverage
```

If the file was already a symlink (some skills use symlinks instead of copies), the drift can never happen — but most skills still use copies for tooling that does not follow symlinks.

## Where to go next

- **CLI commands** — [`sf new`](/cli/sf-new), [`sf update`](/cli/sf-update), [`sf workflow`](/cli/sf-workflow), [`sf skill install`](/cli/sf-skill)
- **Workflow questions** — [Workflow skill](/skills/core-skills)
- **SRS questions** — [SRS walkthrough](/srs/walkthrough)
- **Bug report or unhandled error** — open an issue with `sf status --no-network` + `sf --version` output attached
