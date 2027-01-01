# sf status

Report the current SaaSFoundryAI project state and workflow preconditions (manifest, workflow, SRS module, git, optional GitHub CLI, the CLI that answers, agent instruction files, routing, tier
agents, the release, milestone and stream lines with their open pull requests, and personal skills that shadow the project's). The report states facts; the rules for reading it are in the project
instructions.

## Usage

```bash
sf status [--json] [--agent-friendly | --claude-friendly] [--check-gh] [--no-network]
```

## Options

| Flag                | Description                                                               | Default |
| ------------------- | ------------------------------------------------------------------------- | ------- |
| `--json`            | Machine-readable JSON report (fails with exit code 1 on any `fail` check) | -       |
| `--agent-friendly`  | Markdown report for initialization in any agent host (exit code 0)        | -       |
| `--claude-friendly` | Compatible alias for `--agent-friendly`; existing hooks keep working      | -       |
| `--no-network`      | Skip network-dependent checks                                             | -       |
| `--check-gh`        | Probe for `gh` (GitHub CLI) availability in `$PATH`                       | off     |

## Preconditions

### Configuration

What the manifest declares, and whether the tooling around it is wired up.

| Name               | Checks                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest`         | `.saasfoundry.json` exists at the project root                                                                                                                                                          |
| `workflow`         | `workflow.tool` is set (non-`none`), and its adapter declares a contract (see below)                                                                                                                    |
| `jira-site`        | with `workflow.tool: jira` only: no URL in `workflow.projectUrl`, and no `Project URL` line in the workflow section of the instructions (root and apps). The warning says where one is, never which one |
| `jira-credentials` | with `workflow.tool: jira` only: which source holds the Jira credentials, and with the network whether Jira takes them (see below)                                                                      |
| `srs`              | `tools.srs.enabled` with a `rootPage` configured (skipped when SRS is not installed)                                                                                                                    |
| `git`              | Project is a git repo and the working tree is clean                                                                                                                                                     |
| `gh`               | GitHub CLI available in `$PATH` (only when `--check-gh` is passed)                                                                                                                                      |

The `workflow` precondition reads the adapter of the workflow tool as text, and never runs it (the report is produced at every session start). It is a `fail` when the tool's adapter, in the project
and in this CLI, has no `capabilities` command, which today is `notion` and `linear`: the workflow scripts refuse every ticket command of such a project, with exit 2. Its remediation names the tools
that can be used. It follows the scripts without running the adapter: an installed adapter that declares no contract and is not the GitHub one, or that declares a contract the scripts cannot read
(another version, a shape they refuse), is a `fail` too. It is a `warn` when the project's own GitHub adapter predates the contract (a copy kept next to its `.saasfoundry.new` sidecar): the scripts
keep working with it, as they do only for that adapter, and say so on every run, and `sf update` refreshes it. An adapter that has a `capabilities` command and declares something that is no contract
is not that case: the scripts refuse it, and so does the report. It is also a `warn`, naming the command, when the adapter declares its contract without a core command that only some moves read: the
commands whose guards read it are refused and the others work. It is a `fail` when the missing command is one that every move of a ticket reads (`update-status`, `status`, `get-labels`), since no
ticket can move, and the report does not wait for a board to be attached to say so. Where the text of an adapter does not say what it declares (an answer built at run time), the report stays `ok` and
says that the declaration is only known once the adapter runs. See [the adapter contract](/workflow/github-integration#the-adapter-contract).

The `jira-credentials` precondition exists on a Jira project only. It asks the adapter this CLI ships, never a script of the project, and says which [source](/skills/tool-skills#signing-in) holds the
credentials: the environment, the OS keychain, the entry of `sf tools add atlassian` or the `.env`. It never names the account, the site, the email or the token, in text or in JSON.

| What it finds                                            | `--no-network` (session start)                                                           | With the network (plain `sf status`)          |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| Credentials that can be used                             | `ok`, with the source. The keychain is asked whether it has the item, not for its secret | `whoami`, then `verify`: `ok` when both pass  |
| An entry that is not mode 0600                           | `fail`                                                                                   | `fail`, and nothing is sent                   |
| Credentials that cannot be used, such as a missing email | `fail`                                                                                   | `fail`, and nothing is sent                   |
| No credentials, or an adapter that gave no clear answer  | `warn`                                                                                   | `fail`, and nothing is sent                   |
| `whoami` or `verify` does not pass                       | not tried                                                                                | `fail`, with the message or the checks to fix |
| No answer from Jira within 30 seconds for both           | not tried                                                                                | `fail`                                        |

So on a Jira project plain `sf status` calls Jira each time, takes a few seconds, and exits `1` when Jira is down. `--no-network` sends nothing.

### Agent instructions

Whether the coding agents the project declares (`sf agents list`) read `AGENTS.md` whole. Each problem is a `warn`: the agent still starts, but without some or all of the project's rules, and nothing
in the host says so. A check is skipped when its agent is not declared; `instructionReferences` names no agent and is skipped only when the declaration could not be read.

| Name                    | Checks                                                                                                                                                                                                                                                                                                               | Remediation                                                                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructionShadowing`  | Claude Code: no `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` in the project, its app directories or any parent directory. Claude Code reads them instead of `AGENTS.md`; each one found is listed with its path                                                                                             | Move its content into `AGENTS.md` and delete it. `sf update` does this for files an older harness left; a file above the project is yours to move                                                                          |
| `claudeCodeVersion`     | Claude Code: the `claude` on `$PATH` is 2.1.277 or newer, the first release that reads `AGENTS.md`. Read with `claude --version`, locally, with no network call — also under `--no-network`. Skipped when `claude` is not on `$PATH`                                                                                 | `claude update`                                                                                                                                                                                                            |
| `codexInstructionSize`  | Codex: what Codex loads in the root and in each app directory with an `AGENTS.md` stays within `project_doc_max_bytes`: the value `.codex/config.toml` sets, otherwise its 32 KiB default. The count adds every `AGENTS.md` (or `AGENTS.override.md`) from the Git root down, and the files they import with `@path` | Run `sf agents refresh` or `sf update`, which raise `project_doc_max_bytes` in `.codex/config.toml` (see [`sf update`](./sf-update.md#codex-instruction-limit)), or move detail into docs or skills that `AGENTS.md` names |
| `instructionReferences` | No agent in particular: the `AGENTS.md` of the project and of each app names no `CLAUDE.md` that does not exist, as `apps/api/CLAUDE.md` or a `└── CLAUDE.md` tree line does after a move by release 1.1.0. Each mention is listed with its file and line                                                            | Point each mention at the `AGENTS.md` that replaced the file, or delete it. `sf update` rewrites them while it moves a `CLAUDE.md`; a project already moved is edited by hand                                              |

`--json` also returns the facts behind these checks under `instructions`: the effective agents, the shadowing paths, the Claude Code version read, the bytes counted per directory with the files that
make them up, plus `codexLimit` when `.codex/config.toml` sets `project_doc_max_bytes`, and the missing `CLAUDE.md` files an `AGENTS.md` names (`staleReferences`: file, line, the path as written and
the file it names).

### The CLI that answers

The agent-friendly output names the CLI that produced it on a `cli:` line, right after the `project:` line, and `--json` carries it as a `cli` object: `cli: 1.1.0 (package)` for an installed package,
`cli: 1.1.0 (development checkout: /path/to/SaaSFoundry @ 415509ae)` for a linked checkout. The report states facts only. It no longer ends with a "How to use this output" block of imperatives: what
to do with a `fail`, a `warn` or a `skip`, and the rule that the language of the conversation is not the signal for the language of the artefacts, are read from the **Reading the project status**
section of the generated region of `AGENTS.md`, where the other rules are.

A release candidate (`X.Y.Z-N`, published under the `next` dist-tag) says its npm channel on that line: `cli: 1.6.0-1 (package, next channel)`. The channel is read from the running version alone, so
it is known offline: `--json` carries it as `cli.release.channel` (`latest` or `next`), additively, for a published package. A development checkout follows its sources and has no channel. With the
network, `cli.release.distTags` also carries the `latest` and `next` tags of the public npm registry (`null` when it did not answer within about three seconds).

Three preconditions read that `cli` object. None runs a process.

| Name         | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Remediation                                                                                                                                                                                                                                              |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cliVersion` | The CLI is not older than what last wrote the project: its version is at least the project's `version` (the CLI that last updated it), and the project's harness version is not above the one this CLI installs. Prerelease versions compare as semver does (`1.1.0-rc.1` is older than `1.1.0`). The details name both numbers and the channel                                                                                                                                                                                                                                                                                                      | `npm install -D saasfoundryai-cli@<version>` in the project (or `npm install -g saasfoundryai-cli@latest`, or `@next` when a release candidate last updated the project); for a development checkout, update it and run `npm run build` there            |
| `cliRelease` | The CLI is on the newest release of the npm channel it follows. On `next` (a release candidate), `warn` when the public release of that version, or a later one, is out (`latest` is at or above the candidate's `X.Y.Z`), and `warn` when a newer candidate is out. On `latest`, a newer public release is `ok`, with its command in the details. The dist-tags come from the public npm registry only, not from the registry the project configures. A registry that does not answer is a `skip`, never a `fail`. Left out under `--no-network` (so from the session-start report), for a development checkout and for a version that is no semver | Leave `next` with `npm install -D saasfoundryai-cli@latest` (or `-g`), or move to the newer candidate with `@next`, then run `sf update`. Installing is the developer's decision: ask first. `next` stays on the last candidate after the public release |
| `cliBuild`   | In the SaaSFoundryAI CLI's own repository only: `dist/index.js` exists and is newer than every file under `src/` (tests excluded), because `bin/sf.js` runs `dist/` and nothing rebuilds it after a pull. It compares modification times, so a pull, a checkout or a local edit is seen and a build committed afterwards raises no false warning. Left out of every other project                                                                                                                                                                                                                                                                    | `npm run build`                                                                                                                                                                                                                                          |

All three are left out when the caller does not say which CLI runs. A CLI older than these checks cannot report them, which is why the session-start hook below stops running a bare `sf`.

### The session-start hook

Claude Code runs `sf status` for you when a session starts, and injects its output. The hook in `.claude/settings.json` does not call a bare `sf`, which is whatever comes first on the PATH: an older
SaaSFoundryAI whose report lacks the `delegation:`, `routing:` and `local-ci:` lines, or the Salesforce CLI. It runs the CLI the project resolves, in this order:

1. `node_modules/.bin/saasfoundryai`, the CLI the project installed;
2. `bin/sf.js`, when the project is the SaaSFoundryAI CLI's own repository (its `package.json` names it) and `dist/index.js` is built;
3. `saasfoundryai` on the PATH.

A project's `node_modules/.bin/sf` is not tried, since it can be the Salesforce CLI. The hook enters `CLAUDE_PROJECT_DIR` (the current directory when the host sets none), runs
`status --agent-friendly --no-network` with the stale-skill advisory silenced, and always exits 0. It prints the report, and when it cannot produce one it prints a fact and no instruction:
`- cli: no SaaSFoundryAI CLI found (…)`, `- cli: bin/sf.js is not built (run npm run build); trying saasfoundryai on the PATH`, or `- status: <command> exited <code>`.

`sf update` and `sf agents refresh` replace the bare `sf status --claude-friendly --no-network` command that earlier releases wrote (see
[`sf update`](./sf-update.md#delegation-capture-and-permissions-harness-v5)). In `.codex/hooks.json` the same replacement happens where a project wired the bare command by hand; no hook is added to a
file that has none.

### The CLI's own repository

The SaaSFoundryAI CLI repository runs the managed harness on itself and generates no application. Its manifest still carries `modules.email = { provider: "none" }`, which manifest migration 002 writes
into every manifest that has a `modules` object, stackless ones included. On a `cli` project, that block with a provider of `none` and no database, storage or analytics marker beside it is not a
technical stack: the project reads as `harness` (stack `absent`), not `inconsistent`. Any other marker, or a mailing provider, still reads as contradictory. In the CLI repository itself (the package
named `saasfoundryai-cli` with its `bin/sf.js` and `src/`), the profile reason says so, and `sf status` offers no `sf update --target-profile full` preview. `sf update` keeps depositing the stack
skills there.

### Workflow

The `workflow:` line (`Workflow:` in the human output) names the workflow tool, then the preset and its statuses in the order and the spelling of `workflow.statuses`, so a session reading the
session-start report knows which statuses exist on the project, Human testing among them:

```text
- workflow: github-projects (SaaSFoundry Solo: Backlog → In progress → AI testing → In review → Done)
- workflow: github-projects (SaaSFoundry AI Workflow: Backlog → Ready → In Progress → AI Testing → Human Testing → In Review → Done)
```

Before 1.3.0 the line named the tool only (`workflow: github-projects`). A manifest without `workflow.template` shows the statuses alone (`github-projects (Todo → Done)`), and a project without a
workflow tool reads `workflow: none`. In `--json`, `manifest.workflow` is still the tool, and `manifest.workflowPreset` carries the rest: `{ "name": "SaaSFoundry Solo", "statuses": ["Backlog", …] }`,
`name` being `null` when the manifest records no preset, and the whole field `null` without a workflow tool.

### Delegation consent

On a project with a harness block, the agent-friendly output carries a `delegation:` line and `--json` a `delegation` object: the developer's consent to delegate ticket delivery to background agents
(see [`sf agents delegation`](./sf-agents.md#delegated-ticket-delivery-sf-agents-delegation)). A session learns it from the status it already reads at start-up. The line shows the effective answer,
the layer it comes from and its date, for example `delegation: allowed (shared, 2026-10-19T15:34:52.506Z)`. When a clone overrides the team's default it reads
`delegation: declined (local, <date>; shared team default: allowed)`, and `not-asked` while nobody answered. A corrupt local answer shows as `unreadable (…)` and never fails the status.

### Automatic routing

On the same projects, a `routing:` line (and a `routing` object in `--json`) says where the routing stands in this clone (see
[`sf agents routing`](./sf-agents.md#measured-delegations-and-the-adjusted-routing)). It starts with the grid and what the project replaces in it:
`grid v1, 2 overrides (multi-file-feature → plan; tier build for claude-code)` is the version of the grid this CLI ships, then one entry per kind that `modules.harness.routing` sends to another tier
and one per tier it gives other candidates (`grid v1, 0 overrides` when the project keeps the shipped routing). A tier that names a full model id for a coding agent whose shipped candidates name a
family (Claude Code: `haiku`, `sonnet`, `opus`) is **pinned** to that version, not to the version Claude Code resolves for the family, and the line says so:
`tier plan for claude-code (pinned to claude-opus-5-5)`. When the pinned version is older than one the price catalogue lists for its family, the line also says how to follow the family again, as
information and not as a warning:
`tier plan for claude-code (pinned to claude-opus-5-5; claude-opus-5-6 is listed, to follow the family write opus in its place, then sf agents refresh --scope shared)`. A project that only wanted
another effort writes the alias with that effort, and the tier follows the family again; a pin to the newest listed version, to a version nobody lists, or to the only listed version of a family says
nothing. `--json` carries them in the `routing` object as `gridVersion` and `overrides` (`{ kinds: [{ kind, tier }], tiers: [{ tier, providers, pinned? }] }`, `pinned` being
`[{ provider, model, newer?, family? }]`), next to `tierAgents` ([below](#tier-agents)). The line goes on with the moves the adjustment made that nobody promoted yet, so a session knows the route it
gets is not the shipped one, for example
`routing: grid v1, 0 overrides; 1 local automatic adjustment not promoted (multi-file-feature → fix for claude-code, escalate on 2026-10-20; sf agents routing report, promote or reset)`. It names a
kind the adjustment looked at and cannot move (`terminal-ci (claude-code) held: top-of-ladder since 2026-10-20`) and counts the ones that only wait for evidence. It also says, for each declared coding
agent, whether the hooks that record every delegation are in place **and can run**: `claude-code capture enforced` only when the hook is declared and the project's own CLI answers
`agents outcome capture`; `capture hook declared but the CLI it reaches (<cli> <version>) cannot run sf agents outcome capture` when it does not (install `saasfoundryai-cli` in the project, or upgrade
the `saasfoundryai` on the PATH: until then delegations are not recorded); `capture hook declared but the CLI it reaches (<cli> <version>) is older than the project's harness` when that CLI predates
the version that last updated the project; `codex capture declared` when the hook is there but Codex has to trust it first; `capture hook outdated` for the bare-`sf` hook of the first build or the
hook v1.1.0 or v1.2.0 shipped; `capture hook missing` (`run sf agents refresh --scope shared`); or `capture unavailable (<reason>; record its delegations with sf agents outcome record)` for a host
whose profile declares no hooks, such as Kimi Code, whose delegations are recorded by hand: the reason is the one its profile gives for having none (see
[the capability block](./sf-agents.md#the-capability-block-of-a-profile)). Which hosts have hooks, and whether one must be trusted first, come from the profiles. A damaged local layer shows as
`unreadable (…)` and never fails the status.

**The CLI a hook reaches is not always the one that writes the report.** A hook runs `node_modules/.bin/saasfoundryai`, then this repository's `bin/sf.js`, then `saasfoundryai` on the PATH. A
generated project does not depend on `saasfoundryai-cli`, so its hooks reach the global install, which may be older than the `npx saasfoundryai-cli@<version> status` you run. The probe resolves the
CLI the way the hook does: it skips the PATH entries a package runner adds for its own process (`npx`'s cache, any `node_modules/.bin`), reads the version from that CLI's `package.json` and asks it
for `--help` on the hook's command. `--json` carries the result on each entry of `routing.capture` and `routing.guard` as `cli` and `cliVersion` (additive).

### The guard hook

The `PreToolUse` hook that refuses an agent's own escape hatch, nature label and (for a delegated agent) merge (see [the guard hook](./sf-agents.md#the-guard-hook)) fails open by design: with no CLI
that has `agents guard`, a call goes through unchecked. So its state is never silent. The `routing:` line says it for each declared coding agent, after the capture state, and `--json` carries it as
`routing.guard` (`[{ agent, state, cli?, cliVersion? }]`, additive):

| State                   | Line                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enforced`              | `claude-code guard enforced`: the hook is declared and the CLI it reaches answers `agents guard`                                                                                                                                                                          |
| `declared`              | `codex guard declared (Codex runs it once the .codex/ layer and the hook are trusted)`: Codex is never `enforced`                                                                                                                                                         |
| `declared-not-runnable` | `guard hook declared but the CLI it reaches (<cli> <version>) cannot run sf agents guard`: install `saasfoundryai-cli` in the project, or upgrade the global one                                                                                                          |
| `declared-outdated-cli` | `guard hook declared but the CLI it reaches (<cli> <version>) is older than the project's harness: upgrade it`                                                                                                                                                            |
| `outdated`              | `guard hook outdated (run sf agents refresh --scope shared)`: the hook v1.2.0 shipped, which exited silently on a CLI that could not run it                                                                                                                               |
| `missing`               | `guard hook missing (run sf agents refresh --scope shared)`                                                                                                                                                                                                               |
| `not-enforced`          | `guard unavailable (<reason>)` for a host whose profile declares no hooks (Kimi Code reads hooks from the user's configuration only; the CLI's own guards still refuse). `guard not enforced` for any other: its agent is told to ask the developer, and nothing stops it |

The guard text ends with what the hook does with a shell line that is not one plain command (see
[a shell line that is not one plain command](./sf-agents.md#a-shell-line-that-is-not-one-plain-command)): `; shell shape: refuse` by default (absence in `.saasfoundry.json` means `refuse`), or
`; shell shape: warn (…)` and `; shell shape: off (…)` when `modules.harness.guard.shellShape` says so, with the command that restores the refusal (`sf agents shell-guard refuse`). `--json` carries it
as `routing.shellShape` (`"refuse" | "warn" | "off"`, additive, after `routing.guard`), and a value the CLI does not know reads as `refuse`. The `guardHook` precondition names a mode other than the
default in its details (`claude-code enforced; shell shape warn`).

The `guardHook` precondition, "Guard hook stops an agent from bypassing a guard", is a **`fail`** when an agent's hook reaches a CLI that cannot run `agents guard` (`declared-not-runnable`): the guard
looks declared and every call passes unchecked. It is a `warn` when that CLI runs the guard but is older than the version that last updated the project (`declared-outdated-cli`): it applies an older
set of rules. That `warn` is deliberate, so that a patch release does not put every project that uses an older global CLI into `fail`. In both cases the details name the CLI and its version, and the
remediation gives the command to upgrade it (`npm install -D saasfoundryai-cli@<version>` in the project, or `npm install -g saasfoundryai-cli@latest`). It is also a `warn` when the hook is `missing`
or `outdated` (`sf agents refresh --scope shared`), `ok` otherwise, and skipped without a harness or when the routing cannot be read. The probe asks the CLI the hook would run for
`agents guard --help` and starts nothing else.

### Capture errors

The hooks that record delegations run with their output discarded and exit 0, so a capture that fails (a payload it cannot read, a ledger it cannot write, a routing adjustment it skipped) used to
leave no trace, and the routing learned from fewer outcomes than it was given. The capture now logs each failure in `capture-errors.jsonl`, next to the ledger in the Git directory of the clone (see
[capture and signals](./sf-agents.md#capture-and-signals)), and `sf status` counts the errors of the **last 7 days**, so an old failure does not warn for ever:

- the `routing:` line gains `; 2 capture errors in 7 days, last 2026-11-06: <message>` **only when there is at least one**; `--json` carries `routing.captureErrors` as `{ count, since, last? }`, where
  `last` is `{ at, host, event, stage, message }` (additive: a report built without the log omits the field);
- the `captureErrors` precondition, "Delegation capture records every run", is a `warn` with the count, the last error and where the log is, `ok` when the window holds none, and skipped without a
  harness, when the routing cannot be read, or for a report that did not read the log. The remediation points to the log and to [`sf agents routing report`](./sf-agents.md#the-report), which prints
  the same count. It is also a `warn` when the capture hook reaches a CLI that cannot run `agents outcome capture` or that is older than the project, naming that CLI and the command to upgrade it.

The hooks write to the same log themselves when the CLI they reach fails on their command (an older release with no `agents guard` or `agents outcome capture`; a current one always exits 0): an entry
of stage `cli`, such as `saasfoundryai cannot run agents guard (exit 1): upgrade saasfoundryai-cli in the project or on the PATH`, and the same line on stderr, instead of exiting in silence.

It only reads the log: nothing is written, and a log that is missing or unreadable counts as empty, so the status never fails on it. Outside a Git checkout there is no log.

### Runs that carry no version

A tier that names a family (Claude Code: `opus`, `sonnet`, `haiku`) is measured by the exact version the host says ran. A run for which the host reported none (a transcript that is missing, an id that
cannot be mapped, an Amazon Bedrock ARN) is kept in the ledger and the report but counted in no window, so the routing learns nothing from it. `sf status` says so when it happens, in one line and only
then: the `routing:` line gains `; claude-code: 2 of its 5 runs of the last 7 days carry no version, so nothing is learnt from them (sf agents routing report)` for each coding agent that has at least
one such run among the runs a host hook recorded in the last 7 days (a run recorded by hand, and one replaced by a later stop of its agent, are left out). `--json` carries `routing.versionless` as
`[{ provider, runs, unversioned }]`, absent when every recent run names its version. A tier that pins a model is not concerned: a run with no model falls back to it. Like the capture errors it only
reads the ledger, and a ledger it cannot read says nothing.

### Versions priced as another version

A version the price table of this CLI does not list (a release newer than the CLI) is priced, when the ledger is read, as the newest listed version of its family, and that cost is an estimate (see
[An estimated price](./sf-agents.md#an-estimated-price-for-a-version-the-table-does-not-list)). `sf status` names such a version, in one line and only then: the `routing:` line gains
`; estimated prices: claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet), 2 runs of the last 7 days (the price table of this CLI does not list it, so their cost is an estimate: sf agents routing report)`
for the versions that have a run recorded in the last 7 days (a run replaced by a later stop of its agent is left out). `--json` carries `routing.estimatedPrices` as
`[{ version, pricedAs, family, runs }]`, absent when every recent run is priced for its own version. A version the project prices itself in `modules.harness.routing.adjust.prices` is not concerned,
and neither is a version of a family the table does not list, which stays unpriced. The prices and the tier overrides the costs are read with are the ones **the committed working branch** declares,
exactly as `sf agents routing report` reads them, not the manifest of the worktree `sf status` runs in: a price only this worktree declares is no price yet, for the status as for the report. A version
whose name is plainly of another family than the one its tier names (an unlisted `claude-opus-5-7` on a tier that names `sonnet`, which the Agent tool's `model` parameter can do) is not estimated: the
line gains
`; not estimated: claude-opus-5-7, 2 runs of the last 7 days on a tier of the sonnet family (it is of another family, so unpriced: declare its price in modules.harness.routing.adjust.prices; sf agents routing report)`,
and `--json` carries `routing.notEstimatedPrices` as `[{ version, family, ofFamily, runs }]`, absent when there is none. Like the others it only reads the ledger, and a ledger it cannot read says
nothing.

### Tier agents

The delegation agents that [`sf agents refresh`](./sf-agents.md#tier-agents) writes under `.claude/agents/`, `.codex/agents/` and `.kimi-code/agents/` each carry a model and an effort (a Kimi Code
file carries neither: the route names the model alias a call passes, and `sf status` does not read your Kimi Code configuration). Edit one, delete one, or move to a CLI with a newer grid, and a
delegation runs on a route the routing no longer says, with nothing in the host to tell. `tierAgents` compares every tier agent of the declared coding agents the grid routes with what a refresh would
write now, from the grid this CLI ships and `modules.harness.routing`. It only reads the files: it runs no project code and writes nothing. `--json` lists them under `routing.tierAgents` as
`{ path, state }`.

| State      | Meaning                                                                                                                                                                                                                                                                 | Remediation                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`       | The file is exactly what a refresh would write                                                                                                                                                                                                                          | None                                                                                                                                                                                                                                     |
| `missing`  | The file does not exist                                                                                                                                                                                                                                                 | `sf agents refresh --scope shared`                                                                                                                                                                                                       |
| `outdated` | Nobody edited it: the file is what an earlier refresh wrote, and the grid or the overrides have moved on since                                                                                                                                                          | `sf agents refresh --scope shared`                                                                                                                                                                                                       |
| `edited`   | The file is neither the render nor a recorded baseline (`fileHashes` in `.saasfoundry.json`, or the private inventory of this clone for a tier agent a local setup wrote), or no baseline is recorded. A link, or any file a refresh refuses to touch, counts as edited | Restore it, or move the change to `modules.harness.routing`, then `sf agents refresh --scope shared`. A refresh never overwrites an edited tier agent: it writes a `.saasfoundry.new` sidecar, so delete the file to have it regenerated |

Any state other than `ok` is a `warn` of the `tierAgents` precondition, which lists the files and gives the remediation of each state. It also warns, with what to fix, when the tier agents cannot be
compared at all: overrides in `modules.harness.routing` that do not render, or a private inventory that cannot be read (`routing.tierAgentsIssue` in `--json`). It is skipped on a project without a
harness and when no declared coding agent has a tier agent.

### Local CI pipeline

When the project declares a local pipeline in `.molten/project.json` (MoltenTerm), a `local-ci:` line (and a `localCi` object in `--json`) names it with its job count:
`local-ci: MoltenTerm pipeline (11 jobs)`. The AI Testing step runs that pipeline (`molten ci run <branch>`) when `molten ci status` answers, and the npm suite otherwise. `sf status` only reads the
file: it never runs `molten` or any project code, and a damaged file shows as `unreadable`, without failing the status. The line is absent on a project that declares no pipeline.

A pipeline counts only when `ci.jobs` lists at least one job. A `.molten/project.json` that holds only the project name and icon, or an empty `ci.jobs`, declares no pipeline: the line reads
`local-ci: npm suite (.molten/project.json declares no CI job)` (`{ "runner": "npm", "reason": "no-ci-jobs" }` in `--json`), and AI Testing runs the npm suite.

When the project has a workflow and its code is on GitHub, whatever tool holds the tickets, a `local-ci gate:` line (`local-ci-gate:` in the agent-friendly report, `localCiGate` in `--json`) says
which commit statuses a pull request needs before review and where that list comes from: `workflow.localCi.requiredStatuses` (`2 statuses from workflow.localCi.requiredStatuses`), the jobs of the
Molten pipeline (`11 local-<job> statuses derived from .molten/project.json`), or the status the agent publishes once the project's suite is green (`AI testing / Local CI, published by ai-status…`).
`{ "source": "manifest" | "manifest-none" | "molten" | "agent", "requiredStatuses": [...] }` in `--json`; an unreadable declaration reads `unreadable (…)`. `sf workflow set-local-ci` records the list.

The line follows where the pull-request-ready check is placed (`ci.placement.prReady`, see [`sf ci`](/cli/sf-ci#placement)). Placed on a machine an executor drives, it adds where the statuses are
published from (`2 statuses from workflow.localCi.requiredStatuses, published from mac-mini (ci.placement.prReady: mac-mini)`); placed on GitHub, or on a self-hosted runner, it names the required
checks of the base branch instead (`the required checks of the base branch on GitHub (ci.placement.prReady: github)`); and a placement the gate cannot use shows the local statuses with the reason.
`--json` adds `prReadyGate` (`{ "resource", "mode": "statuses" | "forge", "via", "statuses", "overflow", "allowedProvenance", "recorded", "fallback" }`) beside `localCiGate`, which keeps its shape.

### Dependency scan

A `dependency-scan:` line (`- dependency-scan:` in the agent-friendly report, a `dependencyScan` object in `--json`) shows the scan the project declares in `security.scan` of `.saasfoundry.json` (see
[Dependency security](/guide/dependency-security#where-the-scan-is-declared)): its check, where its report is left, and whether the repository's `.molten/project.json` says the same.

```
dependency-scan: Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json: same)
```

| Line                                                                              | Meaning                                                                                 |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `<check> (report <artifact>/<file>, <format>; <file>: same)`                      | The scan is declared and `.molten/project.json` declares the same one                   |
| `...; .molten/project.json ci.security differs (sf security declare)`             | `.molten/project.json` declares another scan: `sf security declare` shows both and asks |
| `...; .molten/project.json declares no ci.security (sf security declare adds it)` | The repository has the file and no declaration in it                                    |
| `installed, not declared (run sf update)`                                         | The harness's scan is installed and nothing declares it yet                             |
| `none declared`                                                                   | No scan is installed and none is declared                                               |

A repository without a `.molten/project.json` adds nothing to the line: the CLI never creates that file. `--json` carries
`{ "installed", "declared"?, "molten": [{ "repository", "file", "state", "message"? }], "choice"?, "found"? }` with one entry per repository (a multirepo lists each one), `state` being `same`,
`differs`, `absent`, `no-file` or `unreadable`. The status only reads the files: it never runs `molten` or any project code, and a file it cannot read shows as `unreadable` without failing the status.
[`sf security scan status`](./sf-security.md#sf-security-scan) and [`sf security status`](./sf-security.md) print the same with the declared checks.

#### One scan per project

In a project the harness installs a scan in, the line also says whose scan the project runs, and the scans the project already has besides the harness's (see
[A project that already has a scan](/guide/dependency-security#a-project-that-already-has-a-scan)):

| Addition to the line                                                                               | Meaning                                                                                                                     |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `; scan choice: not asked: <checks> found, ask the developer, then sf security scan keep\|replace` | The project runs a scan, nothing is recorded, and the harness installs no second one. The agent asks, then runs the command |
| `; scan choice: project (kept: <checks>)`                                                          | The developer keeps the project's scan                                                                                      |
| `; scan choice: harness`                                                                           | The developer uses the harness's scan                                                                                       |

`--json` carries `choice` (`{ "scan", "decidedAt" }`) and `found` (`[{ "repository", "source": "workflow" | "declaration", "path", "check", "scanner" }]`). With scans found and no choice recorded, the
`dependencyScan` precondition is a `warn` whose remediation is to ask the developer, then run `sf security scan keep` or `sf security scan replace`. It reads local files only, so it holds with
`--no-network`, and it is absent once the developer decided, and in a project the harness does not manage.

### Lines

On a project that has a line besides its working branch (a release, milestone or stream branch: see [Finding the lines](/guide/workflow-system#finding-the-lines)), `sf status` lists the lines in the
order they ship in: the release line, the working branch, the milestone lines, then the streams. The agent-friendly report has one bullet per line under `## Lines`, the human report the same lines
under `Lines`, and `--json` a `lines` object:

```text
## Lines
- release rc-1.6.0: milestone v1.6.0, due 2026-12-31; open PRs: #1450 (draft)
- working develop: milestone v1.7.0, due 2027-01-31; 3 commits behind rc-1.6.0, 2 ahead; open PRs: #1452, #1453
- milestone milestone/1.8.0: milestone v1.8.0, due 2027-02-28; not behind develop; open PRs: none
- [warn] order-disagreement — The due dates order the open milestones 1.6.0, 1.8.0, 1.7.0, but their versions order them 1.6.0, 1.7.0, 1.8.0. The lines follow the due dates.
  - remediation: Fix the due date of the milestone that is wrong on the forge (or its title, when the version is): …
```

Each line says, in this order and only when there is something to say:

| Fact                 | Meaning                                                                                                                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `milestone <title>`  | The open milestone of the line with its due date (`no due date` when it has none); for the working branch, the active milestone, or `no active milestone`; for a stream, its label and the milestones it owns                           |
| `local only`         | The branch exists in this clone and not on `origin` (or `origin only`); `branch not created yet` for a working branch that exists nowhere. Said only when it is not both here and on `origin`                                           |
| `3 commits behind X` | How far the line is from the line before it, by content: the commits of X whose patch is not on the line, then `, 2 ahead` for the line's own. `not behind X` when nothing is missing; `distance from X unknown` when it cannot be told |
| `open PRs: #1, #2`   | The open pull requests whose base is the branch of the line, oldest first, `(draft)` when they are; `none`; `not read` when the forge was not asked or did not answer. More than five are counted (`and 2 more`)                        |

**The distance is by content.** It is the count `workflow-cli.sh content-behind` makes, from the same git primitive (`git rev-list --left-right --count --cherry-pick --no-merges`), once for each pair
of lines: a rebase gives a commit a new id and a squash lands a ticket as one new commit, so comparing ids would read rebased work as missing. The line before a line is the one above it in the order;
a stream is outside the release train and is measured against the working branch. A line is read as `origin` has it, as of the last fetch, and as this clone has it when it is only here; nothing is
fetched, so `--no-network` counts them all the same. A first line has no distance, and neither has a branch that exists nowhere, a history git cannot read, or a shallow clone, whose cut-off history
would make every count wrong: the distance is then `distance from X unknown`, and `null` in `--json`.

**What it asks.** The resolver once (the branches from git, the milestones through the ticket tool of the project: [`sf workflow line list`](./sf-workflow.md#finding-the-lines-line-list) is the same
report), and the open pull requests in one call (`gh pr list --state open`, ten seconds at most), only for a project whose workflow is GitHub Projects and only when it has lines. A forge that fails,
does not answer in time or answers something unexpected leaves the pull requests `not read`, and a note under the lines says why; the status never fails on it.

- **`--no-network`** asks neither the ticket tool nor the forge. The lines are deduced from the branch names, in version order, none is confirmed, every pull request list reads `not read`, and one
  note says so. The distances are still there: git is local. The session-start hook runs with `--no-network`, so the pull requests are read when you run `sf status` yourself.
- **No line, no section.** A project whose only line is its working branch has no `Lines` section, `lines` is `null` in `--json`, and the forge is not asked for pull requests. A branch that matches a
  pattern and is no line (two release branches at once, a stray `milestone/next`) is reported by `sf workflow line list`; it makes no section of its own.
- **What is said.** The errors (`[fail]`) and the warnings (`[warn]`) of the resolver come after the lines, each with what to do about it, the order warnings among them: `order-disagreement` (the due
  dates and the versions order the milestones differently) and `line-out-of-order` (a line on the wrong side of the working branch). The information is left to `sf workflow line list`.
- **Untrusted text.** A branch, a milestone title, a message and a pull request title are written by whoever pushed or opened them: the control characters of each are replaced by `?` and a name is cut
  at 80 characters. The agent-friendly report names a pull request by its number and never shows its title; the human report shows both.
- **`--json`** carries `lines`: the report of `sf workflow line list --json` (see [Finding the lines](/guide/workflow-system#finding-the-lines)), whose `sources` gain `pullRequests`
  (`{ "source": "read" | "offline" | "unsupported" | "failed", "detail": string | null }`) and whose lines gain `pullRequests` (`[{ number, title, draft, url }]`, `null` when they were not read). An
  error that stops the lines from being read shows as `{ "error": "…" }`, and the rest of the status goes on.

### Personal skills

Claude Code gives a **personal** skill (`~/.claude/skills/<name>`) precedence over a **project** skill (`.claude/skills/<name>`), as its [skills documentation](https://code.claude.com/docs/en/skills)
says. A personal copy of a project skill therefore runs in place of the one the project versions, and nothing in the session says so: an older personal `tool-saasfoundry` kept its own
`plan-milestone.sh`, and a personal `tool-github-projects` answered the triggers of the project's `sf-tool-github-projects`. [`sf skill install`](./sf-skill.md#default-scope) wrote into
`~/.claude/skills` by default, which is how most of these copies get there.

The `personalSkills` precondition sets the skills in the home directory against the project's (`.claude/skills`, plus the app directories of a multirepo). Each finding is a `warn`: the session still
runs, on skills the project does not control. It reads folders and files only: no process, no network, so it also answers under `--no-network`.

| Finding              | Checks                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same name            | A folder in `~/.claude/skills` named like a project skill hides it, whatever it contains. When both folders record a `.version` (`sf skill install` writes `{ "cliVersion": … }`; a bare version text is read too), the details say whether the personal copy is the older. A skill with no readable `.version` is reported without a claim about its age |
| Overlapping triggers | A personal skill with another name that repeats a quoted trigger phrase from the `description` of a project skill, for example a personal `tool-github-projects` quoting `"create ticket"` beside the project's `sf-tool-github-projects`. The shared phrases are listed so you can judge each one                                                        |

The remediation names each folder to remove, with the command: `sf skill uninstall --user` for the `tool-saasfoundry` copy that `sf skill install` wrote, `rm -r <folder>` for the others. Nothing is
removed for you: deleting a personal skill is your decision, and moving the folder out of `~/.claude/skills` works as well.

The trigger check is deliberately simple and deterministic. Its limits:

- It compares the **double-quoted phrases** of the frontmatter `description` (the part Claude Code uses to pick a skill), lower-cased with their white space collapsed. Phrases of fewer than three
  characters are ignored. One shared phrase is enough to be reported.
- It does not see paraphrases, unquoted keywords, or anything in the body of the skill; a personal skill that competes without quoting the same phrase goes unreported.
- It can report a generic phrase that two unrelated skills happen to quote. The report lists the phrases, so a false positive is easy to dismiss.
- It looks at `~/.claude/skills` against the project's `.claude/skills` only: skills that plugins or other agents (`.agents/skills`) provide are not compared.
- A personal folder that is a link to the project's own folder is one skill, not a shadow; so is the whole set when you run `sf status` from your home directory.

`--json` returns the facts under `personalSkills`: `{ directory, checked, projectSkills, findings: [{ name, path, shadows?, overlaps }] }`, where `shadows` carries both versions and `older` when they
compare, and `overlaps` lists `{ projectSkill, phrases }`. The precondition is left out when there is no manifest, and is `skip` (never a failure) when the folders cannot be read.

### Runtime

Whether the project can actually **run**, which a well-formed manifest says nothing about. A project can be perfectly configured and still have no `node_modules`, no database answering, and no ORM
client generated — and until these existed, `sf status` reported it as healthy.

| Name           | Checks                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `dependencies` | The root workspace in a monorepo, `api` and `web` otherwise                                                                                    |
| `database`     | Something answers on the port the manifest records. Skipped when the project does not host its own database, and when `--no-network` is passed |
| `ormClient`    | The generated Prisma client is present under the API                                                                                           |

All three are skipped on a project that is not a generated one — the CLI's own repository, for instance.

When any of them fails, [`sf resume`](/cli/sf-resume) is what finishes the job.

## Examples

```bash
# Human-readable status (default)
sf status
```

```bash
# Machine-readable JSON — suitable for scripts
sf status --json
```

```bash
# Explicit initialization in any coding agent
sf status --agent-friendly --no-network
```

## Exit codes

- `0` — All preconditions pass, or either friendly flag was used (both preserve the hook-compatible non-failing exit behavior)
- `1` — At least one precondition has status `fail` (default or `--json` output)

Friendly output can contain failing preconditions even though its process exits successfully. The agent must read and act on those checks. When `--json` and either friendly flag are combined, JSON
output wins and the friendly exit behavior is retained, matching the legacy alias.

The listed skills are filesystem inventory; this report does not prove native skill discovery or hook execution. Use [`sf agents doctor`](./sf-agents.md#diagnosing-agent-capabilities) to distinguish
artifact checks from host capabilities.

## See also

- [`sf new`](./sf-new.md) — Create a new project (resolves a missing manifest)
- [`sf update`](./sf-update.md) — Install additional modules (resolves missing SRS setup)
- [`sf workflow`](./sf-workflow.md) — Configure the workflow tool
