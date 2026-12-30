# Workflow system

SaaSFoundryAI's development harness turns delivery policy into project files, guarded commands and board state. Humans and coding agents read the same `.saasfoundry.json`; neither side has to
reconstruct the process from chat history.

## What the harness installs

- `sf-workflow` — the router, guards and status instructions;
- one board tool skill — `sf-tool-github-projects` for the complete v1 path;
- branch, commit, pull-request and status policy in `.saasfoundry.json`;
- complexity profiles for adaptive analysis and review;
- native child-ticket, test-plan and merge-evidence rules.

The workflow is coding-agent neutral. Claude Code can use the one-line assistant bootstrap; Codex, Gemini CLI, Kimi Code, Qwen Code and generic hosts consume the shared instructions and installed
`sf-*` skills according to their native capabilities.

## Choose a workflow shape

### Team: `saasfoundry`

```text
Backlog → Ready → In progress → AI testing → Human testing → In review → Done
```

This is the complete workflow documented throughout this site.

- **Human testing means feature testing:** validate behavior in a real runtime from the draft PR and test plan.
- **In review means code review:** mark the same PR ready, run full CI and review the implementation before merge.

Use it when product behavior deserves a separate functional checkpoint before code review.

### Solo: `solo`

```text
Backlog → In progress → AI testing → In review → Done
```

Solo removes the separate `Ready` and `Human testing` columns. It keeps planning, implementation, pushes, test evidence, CI and merge guards. `In review` becomes the single human gate: review the PR
and test manually there when needed.

Select a preset during creation or while adding the harness:

```bash
sf new --project-name my-product --profile full --workflow saasfoundry
sf new --project-name my-product --profile harness --workflow solo
sf update --target-profile harness --workflow solo
```

Switch an existing managed project in place:

```bash
sf workflow use solo
sf workflow use saasfoundry
```

The command preserves the project's board, branches and URLs, replaces the status set, regenerates matching status documentation and attempts to align a configured GitHub Project.

### Custom workflow

Interactive setup offers **Custom Workflow**. Define at least two named statuses, give every status a description for agent context and select its board color. Save and reuse the result:

```bash
sf workflow save regulated-team
sf workflow create release-train
sf workflow list
sf workflow show-template regulated-team
sf workflow use regulated-team
```

::: warning Custom means configurable, not unguarded

The built-in Team and Solo presets are the only end-to-end guarded routes in v1. A Custom template can store and synchronise board stages, but the installer does not generate complete status documents
or arbitrary guards for new names. The team must extend the installed skill before using that sequence as a delivery contract.

:::

## The three axes are independent

| Axis           | Controls                                              | Examples                                   |
| -------------- | ----------------------------------------------------- | ------------------------------------------ |
| Workflow shape | Which guarded preset or advanced extension is active  | team, solo, custom                         |
| Complexity     | Analysis, planning and review depth inside the phases | bug, low, medium, complex                  |
| Nature         | Delivery ownership and legal route                    | user-facing, internal, bundled child, Epic |

A complex ticket in Solo still receives deep analysis and adversarial review; it simply has one human PR gate instead of separate feature-testing and code-review columns. A low-risk ticket in the team
preset still passes through its configured stages, with lighter ceremony inside them.

Nature adds guarded exceptions. A bundled child has no PR because its atomic commit ships in its delivery parent's PR. An Epic has neither branch nor PR; its status is derived from native children.

## Pull-request lifecycle

For the team preset:

1. commit and push before AI testing: the pushed-commits guard refuses a ticket whose tracked files are not committed or whose commits `origin` lacks, and names the command to run;
2. publish the test plan and the report as ticket comments, starting with the headings `## Test plan` and `## Test report`;
3. create or reuse a **draft PR** before Human testing, and make the project's local CI green on its head commit: the local CI guard refuses the move to Human testing otherwise (see below);
4. let the developer perform functional feature testing;
5. after approval and non-regression tests, the developer marks the same PR ready (the agent never does on this route);
6. enter In review for code review and full CI;
7. wait for the developer to merge;
8. verify the merge before Done.

```bash
WORKFLOW=.claude/skills/sf-workflow/workflow-cli.sh

$WORKFLOW create-pr 42 --draft      # during AI testing at the latest
# the developer clicks Ready for review; the review listener moves the ticket to In review
# without the listener, once the PR is out of draft:
$WORKFLOW update-status 42 "In review"
# developer merges
$WORKFLOW update-status 42 Done
```

The review listener comes with GitHub Projects. On Jira it is [installed only when you ask](/skills/tool-skills#pull-requests-that-move-tickets).

Without Human testing (the Solo preset, or a `nature:internal` ticket), the agent also opens the draft during AI testing, and marks it ready itself with `ready-pr` at the end of AI testing: In review
is then the human gate.

### Two guards at the edges of AI testing

`update-status` checks two things that used to be instructions only:

- **`→ AI testing` needs pushed work.** The guard reads git alone, so it holds for every workflow tool. It inspects the checkout that holds the work: the ticket branch, the delivery parent's branch
  for a bundled child, a branch the host named (`worktree-agent-<id>`) against the one ticket branch of `origin`, or, from the primary checkout or a checkout on another ticket's branch, the worktree
  of the ticket branch. Tracked changes (staged or not), a branch `origin` lacks, a commit it does not have, a branch it moved past, an unreachable `origin` and a detached HEAD are refused, and the
  message names the commit, push or `git pull --rebase` command. Untracked files only warn. The same check covers the return from Human testing to AI testing after a fix.
- **`→ Human testing` needs a green local CI.** When the code is on GitHub (whatever tool holds the tickets), the guard reads the head commit of the draft PR it just matched, from any checkout, and
  requires the project's local CI statuses green on it. They come from `workflow.localCi.requiredStatuses` when it is recorded (`sf workflow set-local-ci`), otherwise from `local-<job>` for each job
  of `.molten/project.json` when it publishes to GitHub, otherwise from the `AI testing / Local CI` status the agent publishes with `workflow-cli.sh ai-status <ticket> "Local CI" success` once the
  project's suite is green. The refusal names the source and the command to run (`molten ci run <branch>`, or the suite and the `ai-status` call). `workflow-cli.sh local-ci-gate <ticket>` runs the
  same check on its own. A project with no local CI records that with `sf workflow set-local-ci --none`.

A recorded list is pinned: a job added to `.molten/project.json` afterwards is not required until the list is recorded again, or cleared with `sf workflow set-local-ci --clear` to follow the pipeline.
`sf workflow show` and `sf status` print the effective list and where it comes from.

**Full runs are queued.** Several delegated agents in one clone run their full suites through `sf ci queue run`: at most `modules.harness.tests.maxConcurrentFullRuns` at once (one by default), the
heavy local validation first, and a green run on the same clean tree is reused rather than rerun. The queue is plain files in the Git directory of the clone, and the guard hook refuses a delegated
agent's full run started outside it, naming the queued form; see [`sf ci`](../cli/sf-ci.md).

**Where each kind of CI work runs is declared.** `ci.placement` in `.saasfoundry.json` says, for the agent's tests, the pull-request-ready check, the nightly suites and the release builds, whether
they run on GitHub, on this computer or on a machine you lend (`ci.resources`). A project that records nothing runs as it did before; `sf ci placement` shows where each kind runs and why, and
`sf ci policy set fixed <resource>` changes it after you validated the result. See [`sf ci`](../cli/sf-ci.md#placement).

## The UI mockup gate

A ticket that changes the user interface is validated on a mockup before its visual work reaches your review: you see the look first, not in the screenshots of a finished pull request. Three things
carry the gate, with GitHub Projects or [Jira](/skills/tool-skills#the-mockup-of-a-ticket) as the workflow tool.

- **The `ui` marker.** The session labels a ticket `ui` when it creates it (`create-ticket … --ui`, `create-subtask … --ui`) or later with `set-ui <ticket>`, and `clear-ui <ticket>` removes it. The
  label is not a nature label and is not reserved to you: the session sets it, `sf new` provisions it, and `set-ui` creates it when the repository lacks it.
- **The validation record.** Once you have approved a mockup, the session records the mockup's link or path, the date and who approved it. When you supplied the visuals yourself (your own mockup, or
  an exact target screenshot), it records that and what you supplied instead, and no mockup is made. The record is a ticket comment, written by `record-ui-validation` and read back by
  `get-ui-validation`. On Jira it is a property of the ticket, and the comment only shows it.
- **The guard.** `update-status` refuses a `ui` ticket that has no complete record on its way to your review: `→ In review` under the Solo preset, `→ Human testing` (and `→ In review` for a ticket
  that skips Human testing) under the Team preset. The refusal names the `record-ui-validation` command to run, and it comes before the guards of the pull request. A ticket without the marker passes
  exactly as before.

```bash
WORKFLOW=.claude/skills/sf-workflow/workflow-cli.sh

# mark a new ticket, or an existing one (clear-ui removes the marker)
$WORKFLOW create-ticket story "Redesign the login screen" --complexity medium --ui
$WORKFLOW set-ui 42

# record the approval of a mockup, or the visuals you supplied (one of the two)
$WORKFLOW record-ui-validation 42 --mockup docs/mockups/login.html --approved-by "Ada Lovelace" --date 2026-11-23
$WORKFLOW record-ui-validation 42 --supplied "an exact target screenshot, login-target.png"

# read the record the guard reads
$WORKFLOW get-ui-validation 42
```

`--date` defaults to today. `get-ui-validation` prints the latest complete record as one line of JSON, and nothing when there is none. A comment that only quotes the marker, or that lacks one of its
fields (the mockup, the approver and the date; or what was supplied and the date), is not a record.

The guard also refuses the move when it cannot read the ticket's labels, or the record of a ticket that carries the marker (an offline `gh`, an expired token): a read that failed is never taken for a
ticket with no marker, nor for one with no record. Nothing changes on the board: run the move again once the ticket can be read. The SRS, complexity and nature guards still let a failed read of the
labels through. A workflow tool that has no marker and record commands (Linear, Notion) refuses them with exit code `2`.

The refusal is lifted by `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1`, an [escape hatch](#escape-hatches) that is yours to apply, announced and recorded on the ticket like the others. The guard hook refuses
an agent that sets it.

### How an agent works a `ui` ticket

The workflow skill gives every coding agent (Claude Code, Codex, Kimi Code or any other) the same instructions for a `ui` ticket. They name capabilities, never the tool of one host:

- **Design skills.** The agent loads the design and UX skills its host offers before it draws anything, and works as a UI/UX professional, with the project's design tokens and components.
- **A short checklist.** `ui-checklist.md` ships next to the skill's `SKILL.md`: hierarchy; spacing and design tokens; states (empty, loading, error, disabled); accessibility (contrast, keyboard,
  focus, labels); copy.
- **One HTML file as the mockup.** The floor is a single self-contained HTML file: inline CSS, no build step, and it opens in any browser. It is kept with the ticket's evidence (committed on the
  ticket's branch, in `docs/mockups/` unless your `AGENTS.md` names another folder), and its path or link goes into `record-ui-validation`. A richer surface the host offers, such as a Claude artifact
  or a Figma frame, may be added next to it, never in its place.
- **You see it first.** The mockup is shown to you before the visual implementation. The spec, the model, the data and the tests may start meanwhile; only the visual part waits for your OK. When you
  supply the visuals yourself, the session records that with `record-ui-validation --supplied` and no mockup is made.
- **A delegated agent waits for your OK.** The brief of a delegated `ui` ticket says to hold the visual part until the session relays your OK, and to follow the validated mockup. The session is the
  one that shows you the mockup and records your approval; an agent never records an approval you did not give.

Where your project shows a mockup (for example the browser panel of your terminal) and which design tokens it uses are yours to state, in your own `AGENTS.md` and outside its generated region. The
generated region tells the agents to look there; without a statement, the agent gives you the mockup file's path to open in a browser.

## The first ticket

Create tickets through the CLI, so they land on the board in Backlog with their issue type and complexity label:

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-ticket task "Bootstrap the repository" --complexity low
```

A repository with no commit yet has no working branch to branch from and no pull request to merge. For that first ticket only, `bootstrap` does four things:

- commits the setup as the root commit of the main branch;
- creates and pushes the working branch;
- records why on the ticket;
- closes the ticket.

```bash
.claude/skills/sf-workflow/workflow-cli.sh bootstrap 1
```

The Done guard accepts that ticket because the repository's single root commit names it. Every later ticket needs a merged pull request, and no bypass variable is involved.

A project that `sf new` has just generated with a workflow is in this state: `sf new` makes no root commit of its own, so that `bootstrap` can make its own. See
[What `sf new` commits](/cli/sf-new#what-sf-new-commits).

## The ticket comes first

No line of code is written before its ticket exists: the ticket number names the branch (`workflow.branchNaming`) and every commit (`<type>(#<N>): …`). When the ticket tool or the remote is
unreachable (an expired `gh` token, no network), the agent stops, reports the blocker to you with the failing command, and proposes temporary alternatives for you to choose from. It does not pick a
workaround on its own: an agent that once did committed 19 fixes as `fix(#TBD): …` on unnumbered local branches and pushed nothing, and nobody saw the work for two days (#1232). The generated
`AGENTS.md` region and the In progress status document say so.

A project generated with its application stack also enforces it in its git hooks:

- `commit-msg`: commitlint refuses a ticket reference that is not a number (`#TBD`, `#XXX`). There is no hatch: reword the subject once the ticket exists.
- `pre-commit` and `pre-push`: `.husky/workflow-branch-guard.mjs` refuses a branch the workflow does not name. It accepts the `workflow.branchNaming` patterns, `rc-*`, and the main, working,
  pull-request target and release branches. A detached HEAD (every rebase step) and a branch the host named (`worktree-agent-<id>`, Claude Code's isolated worktree) commit freely; the push is checked
  instead, so such an agent pushes to its ticket branch with `git push origin HEAD:<ticket branch>`. A project with no `workflow` block is not checked.

A project installed with the harness alone has no git hooks of SaaSFoundryAI: the instructions carry the rule there.

A project whose tickets have keys instead of issue numbers (`PROJ-12`) says so with `sf workflow set-ticket-key PROJ`. Its branches are `feature/PROJ-12-…` and its commits `feat(PROJ-12): …`, without
a `#`, and the same hooks check them. See [Ticket keys](/cli/sf-workflow#ticket-keys).

## Status and configuration commands

```bash
sf workflow show
sf workflow validate
sf workflow set-working-branch develop
sf workflow set-local-ci --from-molten
sf workflow set-ai-rules

.claude/skills/sf-workflow/workflow-cli.sh status 42
.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "AI testing"
```

Never mutate the board directly to bypass a rejected transition. The rejection is evidence that an entry condition, exit condition or external proof is missing.

In v1, `sf workflow validate` checks local manifest fields only. It does not compare remote board options, so inspect the configured board separately after changing statuses.

The workflow and board scripts colour their messages only when they write to a terminal, stdout and stderr checked apart: a tool that runs them and reads their output gets plain text. Set `NO_COLOR`
to any non-empty value ([no-color.org](https://no-color.org)) to turn colour off on a terminal too.

## Manifest contract

```json
{
  "workflow": {
    "template": "SaaSFoundry AI Workflow",
    "tool": "github-projects",
    "projectUrl": "https://github.com/orgs/acme/projects/1",
    "workingBranch": "develop",
    "prTargetBranch": "develop",
    "requireCodeReview": true,
    "statuses": [
      { "name": "Backlog", "color": "GRAY" },
      { "name": "Ready", "color": "YELLOW" },
      { "name": "In progress", "color": "BLUE" },
      { "name": "AI testing", "color": "PURPLE" },
      { "name": "Human testing", "color": "ORANGE" },
      { "name": "In review", "color": "PINK" },
      { "name": "Done", "color": "GREEN" }
    ]
  }
}
```

The manifest is the source of truth. Status names, branch names and pull-request targets are not inferred from documentation examples.

### Line settings

A project that works on release, milestone or stream lines chooses once how they behave, and the tools that act on lines (the CLI, the agents, MoltenTerm) follow that choice. The manifest holds the
**settings only, never the lines**: each line branch carries its own copy of the manifest, so a release, a milestone or a stream recorded there would make the copies diverge. The lines themselves are
read from the branches of the repository. MoltenTerm reads these keys and never writes them.

| Key                               | Values                                   | Default when absent   | What it sets                                                                                                                      |
| --------------------------------- | ---------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.lines.sync`             | `rebase`, `merge`                        | `rebase`              | How a line is updated on the line before it                                                                                       |
| `workflow.lines.land`             | `merge`, `rebase`                        | `merge`               | How a milestone line lands on the working branch: a merge commit after a final rebase (`merge`), or a rebase for a linear history |
| `workflow.lines.streams`          | a list of `{ name, label, milestones? }` | none                  | The work streams of the project                                                                                                   |
| `workflow.branchNaming.milestone` | a pattern with one `{version}`           | `milestone/{version}` | The branch of a milestone line                                                                                                    |
| `workflow.branchNaming.stream`    | a pattern with one `{name}`              | `stream/{name}`       | The branch of a stream line                                                                                                       |

```json
{
  "workflow": {
    "branchNaming": { "milestone": "milestone/{version}", "stream": "stream/{name}" },
    "lines": {
      "sync": "rebase",
      "land": "merge",
      "streams": [{ "name": "skylode", "label": "stream:skylode", "milestones": ["Skylode 1", "Skylode 2"] }]
    }
  }
}
```

- **Absent means the default.** A manifest without these keys reads with the defaults above, and `sf new` and the presets do not write them out: the table is the contract every tool applies. Adding
  them needs no migration.
- **`workflow.branchNaming.release` is unchanged:** a release line stays `rc-{version}`. A pattern holds its one placeholder and no other, and no space.
- **A stream** has a `name`, a `label` and optionally `milestones`. The `name` is the `{name}` of its branch and must be safe in a ref and in a label: lower-case letters and digits, joined by one `.`,
  `_` or `-` (`skylode`, `platform-2`), and unique in the list. The `label` is the label that the tickets of the stream carry in the ticket tool (`stream:skylode`): `base-branch` matches it, and
  `sf workflow line create --stream` makes it. `milestones` lists the forge milestone **titles** the stream owns, written as the forge spells them: a stream's milestones are free titles (`Skylode 1`),
  not versions.
- **Ticket pull requests into a line** keep the project's merge method: `sync` and `land` govern the lines, not the tickets.
- **A value that does not hold.** The schema refuses an unknown `sync` or `land`, a pattern without its one placeholder and a malformed stream. The CLI does not run the schema when it reads the
  manifest: a hand-edited value that does not hold is read as its default, and `sf workflow validate` reports it.

The same keys, with the `jq` snippets that read them, are in the manifest schema page the harness installs at `.claude/docs/manifest-schema.md`.

### Finding the lines

`sf workflow line list` finds the lines of the project and the order they ship in. The manifest holds the settings above; the branches of the repository and the milestones of the ticket tool hold the
lines; the order is never stored, it is read again from the milestones every time. One resolver answers the CLI, the guards and MoltenTerm, so none of them re-derives it.

| Line        | Its branch                                                | It is a line when                                                                                                           |
| ----------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `release`   | `rc-{version}` (`workflow.branchNaming.release`)          | its version is the title of an open milestone; a project has one release line at a time                                     |
| `working`   | the working branch (`workflow.workingBranch`)             | always, even before the branch exists; it carries the active milestone, the earliest open milestone with no line of its own |
| `milestone` | `milestone/{version}` (`workflow.branchNaming.milestone`) | its version is the title of an open milestone, and no other branch is the line of that version                              |
| `stream`    | `stream/{name}` (`workflow.branchNaming.stream`)          | the stream is declared in `workflow.lines.streams` and its branch exists                                                    |

A branch that matches one of these patterns and is no line is **stray**, and the report says why instead of guessing.

**One line per version.** A version has one line, and when the repository says two things the report names them and picks neither:

- The release branch of a version wins over its milestone branch: `milestone/1.6.0` next to `rc-1.6.0` is stray (`version-taken`).
- Two release branches, or two milestone branches that name one version (`milestone/1.7.0` and `milestone/v1.7.0`), are no line at all: `release-line-conflict` and `milestone-line-conflict` name both,
  and they get no place in the order.
- Two open milestones of one version stand for nothing: the version has no line, it is never the working milestone, and the branches that name it are stray (`milestone-duplicate`). One open milestone
  and a closed one is a warning: the open one stands for the version.
- A milestone that a stream owns is outside the release train: a release or milestone branch that names it is stray (`stream-milestone`), and the milestone is never the working one.

**The order.** The release line comes first, then the working branch, then the milestone lines, then the streams, which are outside the release train (their `order` is `null`). The milestones are
ordered by due date, earliest first and those with no date last, then by version (a prerelease before its release). When the due dates and the versions disagree, the lines follow the due dates and the
report says so (`order-disagreement`): fix the due date on the forge. A line on the wrong side of the working branch is reported too (`line-out-of-order`): a milestone line whose milestone comes
before the working milestone yet is listed after it, or the release line whose milestone comes after it yet is listed before it.

**Without the milestones.** `--no-network` does not ask the ticket tool. A tool that has no milestone list, or a call that fails, cannot answer either. The lines are then deduced from the branch
names, ordered by version, and none is confirmed: every line says `"confirmed": false` and `sources.milestones` says why (`offline`, `unsupported` or `failed`). MoltenTerm applies the same fallback
when no CLI is installed. Two release branches are then a warning and not an error: one of them may be a release that shipped and whose branch nobody deleted.

**What it asks the ticket tool.** The open milestones first, and the closed ones only when a branch names a version that has no open milestone: that is how a release that shipped is told from a branch
with no milestone at all, and the closed list of a long-lived repository is the long one. It follows that an open milestone and a closed one of one version are only reported when a branch needed the
closed ones. Each call is bounded by `--timeout` (15 seconds by default, at most 600): a call that is not done is `failed`, with the time it was given and the option that gives it more. A tool that
polls does it with `--no-network` and confirms with the network when a person asks.

```bash
sf workflow line list                 # a table, then the issues with what to do about each
sf workflow line list --json          # the report, for a tool: schemas/lines.schema.json
sf workflow line list --no-network    # deduce the lines from the branch names, ask nothing
sf workflow line list --fetch         # run `git fetch --prune origin` first (never done otherwise)
sf workflow line list --timeout 60    # give each call to the ticket tool 60 seconds instead of 15
```

`--fetch` reaches the network and `--no-network` forbids it: the two together are refused. The command otherwise only reads: it changes no branch, no milestone and no manifest. The table replaces
every control character of a branch, a title or a message (escape sequences, line breaks, the characters that reorder text) with `?`, so that a name from the repository cannot rewrite the terminal;
the JSON carries the names as they are.

**The report.** `--json` prints the report that `schemas/lines.schema.json` describes, with `schemaVersion` 1. A field is never renamed or removed without a new `schemaVersion`; a test keeps the
schema and the code equal. `ahead` and `behind` are the commits a line has over the line before it and lacks from it, counted by content (below); they are `null` when they cannot be told.

| Object           | Fields                                                                                                     | Notes                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `report`         | `schemaVersion`, `workingBranch`, `sources`, `lines`, `issues`                                             | `lines` are in release order, `issues` are the errors first, then the warnings, then the information            |
| `sources`        | `branches`, `milestones`                                                                                   | `branches.remote` is `origin`, or `null` when the repository has none; `milestones` is `read` or why it was not |
| `line`           | `kind`, `branch`, `where`, `order`, `confirmed`, `milestone`, `stream`, `ahead`, `behind`                  | `where` is `local`, `origin` or both, and empty for a working branch that exists nowhere yet                    |
| `line.milestone` | `title`, `version`, `dueOn`                                                                                | `dueOn` is the UTC date `YYYY-MM-DD`, or `null`; `version` has no leading `v`                                   |
| `line.stream`    | `name`, `label`, `milestones`                                                                              | the declared stream of a stream line, `null` for the other lines                                                |
| `issue`          | `code`, `severity`, `message`, `remediation`, `branches`, `milestones`, `byDueDate`, `byVersion`, `reason` | `remediation` says what to do; `byDueDate` and `byVersion` are set by `order-disagreement` only                 |

**How far a line is from the line before it.** `ahead` and `behind` read the history by content, the way `workflow-cli.sh content-behind` does: a rebase gives a commit a new id and a squash lands a
ticket as one new commit, so comparing ids would read rebased work as missing. `behind` is the number of non-merge commits of the line before it whose patch is not on the line, `ahead` the reverse,
counted by one `git rev-list --left-right --count --cherry-pick --no-merges` call for each pair of lines. The line before a line is the one above it in the order; a stream, which is outside the
release train, is measured against the working branch. A line is read as `origin` has it, as of the last fetch (`--fetch` brings what others pushed first), and as this clone has it when it is only
here. Nothing is fetched, and `--no-network` still counts them: git is local. Both are `null` for the first line, for a branch that exists nowhere yet, when git cannot answer, and in a shallow clone,
whose cut-off history would make every count wrong. [`sf status`](/cli/sf-status#lines) shows the same distances.

**The issues.** Every issue has a code, a severity and a remediation.

| Code                          | Severity                                       | When                                                                                                                               |
| ----------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `milestone-duplicate-version` | `error` (`warning` when the others are closed) | two open milestones name the same version, so neither stands for it and the version has no line; a closed twin leaves the open one |
| `release-line-conflict`       | `error` (`warning` without the milestones)     | two release branches are open at once, so neither is the release line                                                              |
| `pattern-overlap`             | `error`                                        | a branch matches two of the release, milestone and stream patterns, so it is none of them                                          |
| `milestone-line-conflict`     | `warning`                                      | two milestone branches name one version (`milestone/1.7.0` and `milestone/v1.7.0`), so neither is a line                           |
| `stray-branch`                | `warning`                                      | a branch matches a pattern and is no line; its `reason` says why                                                                   |
| `order-disagreement`          | `warning`                                      | the due dates and the versions order the open milestones differently                                                               |
| `line-out-of-order`           | `warning`                                      | a line is on the wrong side of the working branch: a milestone line before the working milestone, or the release line after it     |
| `milestones-unavailable`      | `warning`                                      | the milestones were not read; its `reason` is `offline`, `unsupported` or `failed`                                                 |
| `fetch-failed`                | `warning`                                      | `--fetch` could not fetch `origin`: the branches are what the clone already had                                                    |
| `setting-invalid`             | `warning`                                      | a line setting of the manifest does not hold and is read as its default; its `reason` is the path of the setting                   |
| `milestone-without-due-date`  | `info`                                         | an open milestone has no due date, so it sorts after the dated ones (said for a single one too)                                    |
| `stream-branch-missing`       | `info`                                         | a declared stream has no branch yet                                                                                                |
| `no-remote`                   | `info`                                         | the repository has no `origin`: only its local branches are read                                                                   |

The `reason` of a `stray-branch` is `milestone-missing` (no milestone has the version of the branch), `milestone-closed` (that milestone is closed: the release shipped), `milestone-duplicate` (two
open milestones have that version), `not-a-version` (the branch is named after something else, such as `milestone/next`), `stream-milestone` (a stream owns that milestone), `stream-undeclared` (no
stream is declared under that name) or `version-taken` (the release branch of that version is its line).

**Exit codes.** A caller reads the status before the report.

| Code | Meaning                                                                                                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The lines were resolved, warnings and information included                                                                                               |
| `2`  | The report holds an `error` issue. The report is still printed, in full, because the caller needs the lines to act on the error                          |
| `1`  | The lines could not be read (not a git repository, a failure that is none of the issues above), or the command was misused; nothing is printed on stdout |

### The milestone gate

A milestone reports where a release stands and refuses nothing: that is still true of `milestone readiness`, which asks for an acknowledgement to continue on an incomplete one. One check is the
exception, and only for a line tied to a milestone: its freeze and its release wait until the milestone holds no open ticket. `sf workflow line gate` asks it, and an acknowledgement never passes it: a
ticket is moved, cancelled or finished.

```bash
sf workflow line gate freeze 1.6.0 --ticket 1436      # before the release branch of 1.6.0 is cut
sf workflow line gate release rc-1.6.0 --ticket 1436  # before that release branch is released
sf workflow line gate freeze                          # the active milestone of the working branch
sf workflow line gate release --json                  # the release line; the verdict as JSON, for a tool
```

| Argument            | Meaning                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `freeze`, `release` | What is about to happen to the line: its release branch is about to be cut, or about to be released                                                                            |
| `<version>`         | `freeze` only: the version, with or without a leading `v`. The version of the active milestone of the working branch when absent                                               |
| `<branch>`          | `release` only: the release branch, as `workflow.branchNaming.release` spells it. The release line when absent; the command is refused when no release line is open            |
| `--ticket <id>`     | The release ticket. It is open while its own line is released, so neither it nor the tickets that hold it (its Epic, up the parent chain) count, when the milestone holds them |
| `--json`            | The verdict as JSON (`schemaVersion` 1, `schemas/line-gate.schema.json`) instead of text                                                                                       |
| `--timeout <s>`     | Seconds each call to the ticket tool may take, 1 to 600 (default 15), as for `line list`                                                                                       |

**How it decides.** It asks the ticket tool for the open milestones once, takes the one that is titled for the version, and asks for the open tickets of that milestone only. It changes nothing.

| Reason                    | Verdict   | When                                                                                                                                                                                           |
| ------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-milestones`           | `pass`    | the ticket tool has no milestones, or the project has no workflow skill: nothing to wait for                                                                                                   |
| `no-milestone`            | `pass`    | no open milestone is titled for the version (a release that shipped has a closed one), or the working branch has no active milestone: the line is tied to no milestone                         |
| `milestone-clear`         | `pass`    | the milestone holds no open ticket, the release ticket and what holds it left out (`excluded` names them)                                                                                      |
| `open-tickets`            | `refused` | the milestone still holds open tickets: they are listed, with what to do                                                                                                                       |
| `milestone-duplicate`     | `refused` | two open milestones are titled for the version, so it cannot be told which one ships                                                                                                           |
| `milestones-unreadable`   | `unknown` | the milestones could not be read: a failed call, a call that did not answer within `--timeout`, an answer that is not what the adapter promises, an adapter that cannot say what it implements |
| `open-tickets-unreadable` | `unknown` | the open tickets could not be read, or the list is incomplete: the search index of GitHub or of Jira lags behind a milestone, and a list shorter than the count of the milestone is refused    |
| `lines-unreadable`        | `unknown` | no version or branch was named and git cannot be read to find the line                                                                                                                         |

A project that has milestones and a gate that cannot tell is refused, never passed: not knowing refuses. A project with no milestone to wait for passes.

**Three ways out.** Each open ticket is listed with its identifier, its title and its URL, and the gate says what can be done about it:

- **Move it** to the next milestone in release order, or to another one when there is none: `sf workflow line move <ticket> <milestone>` sets the milestone and takes the work of the ticket to the line
  of that milestone ([Moving a ticket to another line](#moving-a-ticket-to-another-line)); `workflow-cli.sh milestone assign <ticket> <milestone>` changes the milestone only.
- **Cancel it** in the ticket tool (on GitHub, close it as not planned): a cancelled ticket is no longer open. No command cancels a ticket.
- **Finish it**: deliver it through the workflow until it is Done.

Then run the gate again: its last line is the command to run.

**Exit codes.** A caller reads the status before the report.

| Code | Meaning                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The line may go ahead (`pass`), also for a project whose line is tied to no milestone                                                                |
| `2`  | A rule refused it (`refused`): open tickets, or two open milestones of one version. The verdict is printed in full                                   |
| `1`  | The gate could not tell (`unknown`: the verdict is printed), or the command was misused (a version that is none, no release line; nothing on stdout) |

**Where it runs.** The release is checked mechanically: `workflow-cli.sh ready-pr <ticket>` finds the open pull request of the ticket into the release branch (from this repository, with a head that
follows the release branch pattern and a body that has one `Closes #<ticket>` line, which `--pr` and `--head` narrow) and runs `sf workflow line gate release <head> --ticket <ticket>` before the
ticket tool marks it ready. A refusal, a gate that could not tell and a list of pull requests that cannot be read all stop it with exit status 2, and the pull request stays a draft. A ticket that has
no such pull request, a ticket tool without milestones and the other pull request commands are untouched. A project that has no SaaSFoundryAI CLI to ask is warned, with the command to run by hand, and
`ready-pr` goes on.

The freeze is run by `sf workflow line create --freeze` ([Creating a line](#creating-a-line)): it asks this gate first and cuts the release branch only once it passes.
`sf workflow line gate freeze <version> --ticket <release ticket>` stays the way to ask the question alone. The release ticket is open in its own milestone, and `--ticket` is how the gate leaves it
out.

**What is not gated.** `create-pr` of the release pull request (it runs after the cut, so a refusal would come too late), the GitHub "Ready for review" button, and the merge: the forge's own branch
protection is out of the scope of the gate. A ticket that is not a release ticket is never asked.

**The verdict.** `--json` prints the verdict that `schemas/line-gate.schema.json` describes, with `schemaVersion` 1: `action`, `target` (`branch`, `version`), `verdict`, `reason`, `milestone`
(`title`, `version`, or `null`), `openTickets` (`ticket`, `title`, `url`, `parent`), `excluded`, `waysOut` (`kind`: `move`, `cancel` or `finish`, and its `instruction`), `detail` and `remediation`. A
field is never renamed or removed without a new `schemaVersion`; a test keeps the schema and the code equal. The text prints every title, URL and branch with its control characters replaced by `?`;
the JSON carries them as they are.

### Creating a line

`sf workflow line create` cuts a line on origin, protects it and, for a stream, labels and declares it. `line list` and `line gate` only read: this is the command that writes. One run makes one line,
with one of three forms.

```bash
sf workflow line create --milestone 1.8.0                    # milestone/1.8.0, for a version that ships after the active one
sf workflow line create --stream skylode                     # stream/skylode, its label stream:skylode and its entry in the manifest
sf workflow line create --stream skylode --label team:sky    # the same, with the label that the tickets of the stream already carry
sf workflow line create --freeze --ticket 1437               # rc-<version of the active milestone>, once the milestone gate passes
sf workflow line create --freeze 1.6.0 --ticket 1437         # the same, for the version it names
sf workflow line create --milestone 1.8.0 --dry-run          # read everything and print the plan: nothing is pushed, protected, labelled or written
```

| Option            | Meaning                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--milestone <v>` | Cut the milestone line of a version, with or without a leading `v`                                                                                    |
| `--stream <name>` | Cut the line of a stream: its `name` is the `{name}` of the branch, with the characters a stream name allows ([Line settings](#line-settings))        |
| `--freeze [<v>]`  | Cut the release line, after the [milestone gate](#the-milestone-gate). The version of the active milestone of the working branch when absent          |
| `--ticket <id>`   | `--freeze`: the release ticket, open in its own milestone, so that neither it nor what holds it keeps the gate from passing                           |
| `--label <label>` | `--stream`: the label that the tickets of the stream carry, `stream:<name>` when absent. It is recorded in the manifest, and `base-branch` matches it |
| `--dry-run`       | Read everything, print the plan, change nothing                                                                                                       |
| `--timeout <s>`   | Seconds each call to the ticket tool may take, 1 to 600 (default 15), as for `line list`                                                              |

Exactly one of `--milestone`, `--stream` and `--freeze` is given. There is no `--json` and no way to leave the protection out yet: both are follow-ups.

**Where each branch is cut from.** Always from what origin has after a `git fetch --prune origin`, never from a local branch, so the branch is the same whatever this clone holds. No local branch is
created and the checkout never moves.

| Line        | Its branch            | Cut from                                                                             | Refused (exit status 2) when                                                                                                                                                                                                                                                            |
| ----------- | --------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `milestone` | `milestone/{version}` | the line before it in release order when that one is a line, else the working branch | no open milestone is titled for the version (`milestone-missing`: create it first), the milestone is the active one or comes before it (`not-after-active`), the version already has a release or a milestone line, a stream owns the milestone, or the branch exists and is not a line |
| `stream`    | `stream/{name}`       | the working branch                                                                   | the branch exists and is not a line, or the stream is declared with another label than `--label` (`stream-label-mismatch`)                                                                                                                                                              |
| `release`   | `rc-{version}`        | the working branch                                                                   | the [milestone gate](#the-milestone-gate) refuses (`gate-refused`), or another release line is open (`release-line-open`)                                                                                                                                                               |

A line that already exists on origin is not cut again and is not an error: that step answers `already`, and what protects the line is still checked. The milestones are read through the ticket tool,
and a project whose tool lists none cannot be asked for a milestone line: that is exit status 2 for a tool that has no milestones, and 1 when the milestones could not be read (a failed call, a
timeout), because not knowing is not the same as no. For a freeze, a gate that cannot tell is exit status 1, and nothing is cut.

**The plan.** Nothing is changed before the plan is printed, and `--dry-run` stops there. The command fetches origin (which moves only the remote-tracking branches of this clone), reads the lines, the
milestones, the branches and, on GitHub, the rulesets of the repository, then prints: the base and the commit it is cut at, the branch and whether it is new, what protects it and what will be written,
whether the token is an administrator, and the numbered steps. A refusal is printed in place of a plan, with what to do. The branch name, a title or a message from the repository reaches the terminal
with its control characters replaced by `?`, as for the other line commands.

**Pushing the branch.** The branch is created in one push, `git push --no-verify origin <commit>:refs/heads/<branch> --force-with-lease=refs/heads/<branch>:`: the lease on an empty value makes origin
refuse the push when the branch already exists, so a branch someone created meanwhile is never overwritten, and the step answers `already`. The client-side hooks are skipped (`--no-verify`): the
commit is one that origin already holds, so there is no work for them to check. A push can start the CI workflows that run on the name of the branch, and the plan says so.

**What protects a line.** The forge protects branches by pattern, so the rulesets cover a kind of line and not one branch: the next branch of that pattern is covered the moment it exists. They are
repository rulesets, and a branch that is created before the ruleset that covers it would be open for a moment, so a freeze applies the protection first.

| Line                                      | Ruleset                                   | Covers                                              | Rule                                                                                                                                                                       |
| ----------------------------------------- | ----------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| release                                   | `SaaSFoundry lines: release`              | `refs/heads/rc-*` (`workflow.branchNaming.release`) | `non_fast_forward`: no force push. Not `deletion`: the release branch is deleted once it has shipped                                                                       |
| milestone and stream, with `sync: merge`  | `SaaSFoundry lines: milestone and stream` | the milestone and stream patterns                   | `non_fast_forward`: a line that is merged into never takes a force push                                                                                                    |
| milestone and stream, with `sync: rebase` | none                                      | -                                                   | A rebased line is pushed with a lease, so a rule against force pushes would stop it. A ruleset of that name left from `sync: merge` is shown and deleted, and no other one |

A ruleset of ours that already exists is brought up to date by adding what is missing, never replaced: the rules, patterns, exclusions and bypass actors an administrator added stay. The command adds
no bypass actor. A ruleset with another name is **foreign**: when it refuses a force push on a line that has to take one, the plan names it, with where it comes from, and nothing edits it. The working
branch is only reported, never created or changed: when no ruleset requires a pull request or a check on it, the plan says it is unprotected. Classic branch protection is not read, because GitHub
shows it to administrators only, so a line that a classic rule protects can still be reported as unprotected by a token that is not one.

**Who may write.** The command reads whether the token is an administrator of the repository (`permissions.admin` of `repos/<owner>/<repo>`; the repository is named explicitly, from the URL of origin)
and the plan prints `admin yes`, `no` or `unknown`. Without it no ruleset is written. On a private repository, rulesets need GitHub Pro, Team or Enterprise, and the 403 of a plan that has none is
reported as such. An `origin` that is not a repository of GitHub is not read or written at all: the plan gives the rule to apply by hand, and the command goes on with a warning.

**When the protection cannot be applied.** The line exists, and the command does not say it is done: it exits with status 1, prints what is in place and what is not
(`Line create: <branch> is NOT complete`, one row per step), why, and the command that an administrator of the repository runs: a `gh api` call with the body of the ruleset, written to a file for this
run only. Every step is idempotent, so the same command run again finishes the rest, with an administrator's token, and each step already done answers `already`. A freeze pushes the release line even
when it could not protect it, and says so; it prints the version it froze in the command to run again, because once the release line is open the active milestone is the next one. The branch of a
milestone or a stream is pushed first and protected after, a freeze the other way round.

**A stream.** Three things go with the branch. The label is made through the ticket tool, by `workflow-cli.sh label ensure <label>` (GitHub Projects: `github-projects-cli.sh ensure-label`; Jira makes
a label when a ticket first takes it, so there is nothing to create), and a tool whose adapter cannot make a label answers with exit status 2: the label is then left to you and the command warns. The
stream is added to `workflow.lines.streams` of `.saasfoundry.json` in **this checkout**, as `{ name, label }`, and **never committed**: it is a change of the project like any other, so it goes through
a pull request into the working branch. The command prints that. Each line carries its own copy of the manifest, so the entry reaches a line when its branch is updated from the working branch, and
until the entry reaches the branch a ticket is not routed to the stream. The file is written back as plain two-space JSON, so run the formatter of the project on it before committing.

| Code | Meaning                                                                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The line exists on origin, with the protection it needs, or the command was a dry run                                                                                                    |
| `2`  | A rule refused it and nothing was changed: a version out of order, a line already there for the version, a milestone that is missing, a gate that refuses                                |
| `1`  | The command was misused, it could not tell (milestones unreadable, gate unknown, no `origin`), or a step failed: the report says what is in place and the same command finishes the rest |

**Who runs it.** The session or the developer. In Claude Code the command asks before it runs, `--dry-run` included, and the guard hook refuses a delegated agent every form but `--dry-run`: an agent
that needs a line reports which one and lets the developer decide, and may read what it would do with `--dry-run`. The release of this repository is unchanged: the release line is still cut by the
release pipeline once `sf workflow line gate freeze` has passed. `sf workflow line create --freeze` is the way for a project that cuts its own release branch.

### Keeping the lines current

A line is cut from the line before it and then lives on its own, so it falls behind: the working branch takes fixes, milestone +1 does not have them, milestone +2 has neither those nor the new work of
milestone +1. `sf workflow line sync` brings each line back onto the line before it, **nearest first**, so that milestone +2 goes onto the new milestone +1 and not onto the old one.

```bash
sf workflow line sync                 # print the plan, then bring each line onto the line before it and push it
sf workflow line sync --dry-run       # read everything and print the plan: nothing is rebased, merged or pushed
sf workflow line sync --timeout 30    # seconds each call to the ticket tool and to the GitHub API may take, 1 to 600 (default 15; 30 at least for the GitHub API), as for `line list`
```

`--timeout` bounds the calls that wait on a service: the ticket tool, the list of the open pull requests (`gh pr list`) and the reads of the repository and its rulesets (`gh api`, never less than 30
seconds). It does not bound git: a fetch or a push has a bound of its own (two minutes), and a rebase ten.

| Line                          | Brought onto                                                          | Written                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| release line (`rc-{version}`) | -                                                                     | **Never.** A release line takes fixes through reviewed pull requests, and nothing rewrites it                          |
| working branch                | -                                                                     | **Never.** Only a reviewed pull request changes it. The plan only says whether the fixes of the release line are on it |
| milestone lines               | the line before it in release order, the working branch for the first | Yes: rebased or merged, then pushed                                                                                    |
| streams                       | the working branch                                                    | Yes: rebased or merged, then pushed                                                                                    |

A line that already holds the line before it is left alone (`already`), unless the line before it is rewritten in the same run: the next one follows it. A line that exists in this clone only is
refused, because the lines are kept current from what origin has. A line that is `already` current can still have ticket branches built on the commits it had **before** it was rewritten (a run that
stopped after the line was fixed by hand): those follow it (`restacked`, below).

**How a line is brought onto the other** is `workflow.lines.sync` ([Line settings](#line-settings)):

| `sync`             | What happens to a line                                                                                                                                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rebase` (default) | The line is replayed onto the new line before it with `git rebase --update-refs`: a commit that the line before already holds by content is dropped, so a fix cherry-picked onto the line is not applied twice. The **open ticket branches** of this repository move with it (below), and the line is pushed with a lease. It needs git 2.38 or later |
| `merge`            | The line before it is merged into the line with a merge commit, and pushed as a fast-forward, under the lease on the commit that was read: nothing is rewritten. No ticket branch is touched: they merge their line when they need it                                                                                                                 |

**The ticket branches.** In rebase mode a ticket branch built on a line would be left on the old commits when the line is rewritten. The head of each open pull request of this repository into a
rebased line is rebased onto the new line and pushed with it, a draft included. A pull request whose base is itself the head of another pull request (a stack) goes with the branch it is stacked on,
the base first, so the stack is still a stack on origin; one stacked on a branch that is not moved is listed by hand, with the branch it waits for. A head is left alone, and listed **by hand** in the
plan, when:

- it is in a fork (this repository holds no such branch);
- its name is not that of a ticket branch (`workflow.branchNaming`: the patterns with a ticket number, `feature/{N}-…` and `fix/{N}-…` by default), so that a bot's branch or a person's own is never
  rewritten;
- origin no longer has the commit the pull request showed (somebody pushed since);
- it is checked out in a worktree of this clone, or that worktree is in the middle of a rebase (git calls its HEAD detached, and it is somebody's work in progress);
- it is a branch that is never rewritten.

A line that is `already` current, whose ticket branches were cut from the commits it had before it was rewritten, moves those branches onto it and pushes only them (`restacked`): this clone finds them
in the reflog of `origin/<line>`, so it is the clone that ran the sync, or fetched the rewritten line, that knows. The list of the open pull requests is read through `gh pr list`: a project whose code
is not on GitHub, a call that fails, or a repository with more than 500 open pull requests (the list would be cut) refuses a rebase (exit status 1) instead of leaving the tickets behind.

**The plan.** Nothing is changed before the plan is printed, and `--dry-run` stops there. The command fetches origin (which moves only the remote-tracking branches of this clone), reads the lines, the
milestones, the open pull requests and, on GitHub, the rulesets of the repository, then prints one row per line (`release line, never rewritten`, `working branch, never rewritten`,
`already on <line>`, `rebase onto <line>` with the commit it replaces and the number of commits it replays, or `merge <line>`), the tickets that move with it, the tickets left by hand, the branches
that are pushed, and the warnings. A warning says when the release line holds fixes that the working branch lacks (open a pull request from the release line into the working branch and merge it with a
merge commit: this command never writes either of them).

**Where the work is done.** In a scratch repository in the temporary directory of the machine, which reads the commits of this clone and holds no branch but the ones of the run. This checkout, its
branch, its index and its local branches are never touched, and no hook runs. (A worktree of this clone would share its branches, and `git rebase --update-refs` would move every local branch that sits
in the range it replays: that is why it is not used.) The commits it makes are pushed from this clone, with its credentials, and the scratch repository and the temporary references it leaves in this
clone (`refs/sf-line-sync/…`) are removed when the run ends; a run that was killed leaves them, and the next run removes them.

**What is pushed, and how.** Every branch of a run is checked against a list that no option lifts: never the working branch, the PR target, the release branch, the default branch of origin, a release
line (`rc-*` and `workflow.branchNaming.release`), or a branch that the plan does not name. The default branch of origin is the one this clone recorded (`refs/remotes/origin/HEAD`), else the one
origin names (`git ls-remote --symref origin HEAD`): when neither says, a sync that has something to rewrite refuses (exit status 1) rather than push with a name missing from that list
(`git remote set-head origin --auto` records it). A rewrite is pushed with `--force-with-lease=refs/heads/<branch>:<commit>` on the commit that was read just before, never `--force` and never the bare
lease that a background fetch can make succeed, and a line and its tickets are pushed in one `--atomic` push: all of them or none. A merge is pushed as a fast-forward, under the same lease: a line
that somebody moved since it was read is refused even when the push would still be a fast-forward. A push URL that starts with `-`, which git would read as an option, is refused. A push that origin or
a rule refuses leaves everything where it was, and a rerun tries again.

**The commits a sync replays are not signed.** The scratch repository reads nothing of your own git configuration (not `commit.gpgsign`, not a signer, not a `rebase.*` setting): a signer that fails or
that prompts would stop a rebase with no file in conflict. A ruleset that requires signed commits therefore refuses the push, and the report says so in its own words; set `sync` to `merge` for such a
line, or rebase it by hand.

**A conflict on a line** stops the cascade at that line (exit status 2): the report names the line, the commit and the files, the lines before it that were pushed stay pushed, and nothing after it is
tried. Fix it where you work: fetch, replay the line onto the new line before it (`git rebase --onto origin/<line before> <old commit> <line>`; in merge mode `git merge origin/<line before>`, then
`git commit`, then `git push origin HEAD:<line>`, which is a fast-forward), push it, and run `sf workflow line sync` again. The lines before it answer `already`, and the cascade goes on from there. A
scratch repository holds no state: nothing of the conflict is left to clean up.

**A conflict on a ticket branch** does not stop the line: the line and the other tickets are pushed, the ticket that conflicts is left where it is (it is still on the old commits of its line) and
listed as `Left for you`, with the files, the commit, and the command that replays it from the commit it was built on onto the line, which is on origin by now. The cascade goes on, and the command
exits with status 2 so that nobody takes the run for a clean one. Once the ticket is fixed and pushed, the next run has nothing left to do; if it is not, the next run tries it again (this clone finds
it in the reflog of `origin/<line>`).

**After a rebase, the other clones.** A rewritten branch has new commits, so every clone that has it resets it: `git fetch origin`, then `git reset --hard origin/<branch>`, or
`git rebase --onto origin/<branch> <old commit> <their branch>` to carry what they have not pushed. This clone is told which of its local branches hold commits origin does not have, and which are
checked out in a worktree: they are left as they are. The report ends with the command that puts each pushed branch back where it was, under the lease on the commit it was pushed at.

**The exit codes, and what stops it before anything is pushed.**

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Every line is on the line before it (synced now, or `already`), or the command was a dry run that can go ahead                                                                                                                                                                                                                                                                                        |
| `2`  | A rule refused it, a conflict stopped it, or a ticket branch conflicted and was left for you. A rule: an error in the lines, a milestone line out of order, a ticket tool that lists no milestones, a line that is not on origin, or a ruleset that refuses force pushes on a line that would be rebased (`sync: merge` never forces, so it is not asked)                                             |
| `1`  | The command was misused, or it could not tell (milestones unreadable, open pull requests unreadable or more than 500 in rebase mode, ancestry or worktrees unknown, the default branch of origin unknown, a shallow clone, git older than 2.38 in rebase mode, no `origin`), or a step failed (a push refused, a lease lost): the report says what is in place and the same command finishes the rest |

The rulesets are read as `line create` reads them. A ruleset that is not ours is never edited: the refusal names it, with where it comes from, and what to do (exclude the lines from it, or set `sync`
to `merge`). A ruleset of ours left from `sync: merge` is named too: `sf workflow line create --milestone <version>` removes it.

**Who runs it.** The session or the developer. In Claude Code the command asks before it runs, `--dry-run` included, and the guard hook refuses a delegated agent every form but `--dry-run`: an agent
that finds a line behind reports which one and lets the developer decide, and may read what the sync would do with `--dry-run`.

### Branching a ticket from its line

A ticket's work starts from the line it belongs to, and its pull request goes back into that line. `workflow-cli.sh base-branch <ticket>` names the branch: it prints it on stdout, says why on stderr
and changes nothing. It reads the ticket's labels and milestone through the ticket tool, and the lines through `sf workflow line list --json`, so it never derives a line itself.

| The ticket                                                                               | Its base                                                          |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| carries the label of a declared stream, or is in one of the milestones the stream owns   | the stream's branch (`workflow.branchNaming.stream`)              |
| is in a milestone that has a release or a milestone line                                 | that line                                                         |
| is in the active milestone, is in a milestone with no line, or is in no milestone at all | the PR target: `workflow.prTargetBranch`, else the working branch |

The base is used in two places, and both name it the same way:

- **The worktree.** The delegation brief names it as the branch the agent's worktree is cut from (`git worktree add <path> -b <branch> origin/<base>`), and a ticket built by the session starts from it
  too.
- **The pull request.** `create-pr` opens the pull request against it, by passing `--base` to the pull request script (`github-pr-cli.sh`). A release pull request keeps going to the release branch,
  whatever milestone the release ticket is in, and a `--base` the caller gives wins.

A project with no lines never sees a difference: every ticket answers the PR target, as it did before.

**When the base cannot be settled.** The command never guesses a line, and says what it did.

- A stream, or a line of a milestone, whose branch is not on origin (or is only in this clone) stops the command, with exit status 2 and no pull request: there is nothing to branch from, and a pull
  request into the PR target would deliver the line's work to the wrong place. Create or push the branch, then retry.
- A ticket that matches several streams stops it too: keep one of them on the ticket.
- A ticket tool that refuses to say the milestone of the ticket (exit status 2 of `milestone of`, such as a ticket in two releases) stops it as well, with exit status 2 and the reason of the tool: fix
  the ticket, then retry.
- When the lines cannot be confirmed (no CLI found, `sf workflow line list` failed, the milestones were not read, or a ticket tool older than the workflow CLI that cannot answer `milestone of`), the
  PR target is used and a warning on stderr says why. If the milestone has a line, branch from it by hand and open the pull request against it.

**What the pull request runs.** The CI workflows that `sf new` generates run on a push, a pull request and a merge group into the working branch, the release branch and every line: `rc-*`,
`milestone/**` and `stream/**`, derived from `workflow.branchNaming` when a project renames its patterns. The dependency security workflow runs on a pull request into them too. A pull request into a
line therefore reports the checks the project requires. `sf update` refreshes the two files, and this repository's own workflows name the same lines.

**Review and Done.** A pull request into a line moves its ticket like one into the PR target: `sync-pr-review` moves it to In review and to Done, and `update-status <ticket> Done` accepts the merge.
See [Done and review on a line](#done-and-review-on-a-line).

### Moving a ticket to another line

The milestone of a ticket says which line its work ships on. Changing the milestone alone (`workflow-cli.sh milestone assign`) leaves the work where it was: the pull request still goes into the line
of the old milestone, or the commit that was merged is on a line that ships too late or too early. `sf workflow line move` changes the milestone and takes the work with it.

```bash
sf workflow line move 1439 1.8.0              # print the plan, then move the ticket and its work to the line of v1.8.0
sf workflow line move 1439 1.8.0 --dry-run    # read everything and print the plan: nothing is retargeted, pushed, opened or written
sf workflow line move 1439 1.8.0 --timeout 30 # seconds each call to the ticket tool may take, 1 to 600 (default 15)
```

`<milestone>` is the version of an open milestone, with or without the `v` (`1.8.0`, `v1.8.0`). Its line is the release line or the milestone line of that version, or the working branch when the
milestone is the active one. `--timeout` bounds the calls to the ticket tool and the forge, not git: a fetch and a push have a bound of their own.

**What it does** depends on where the work of the ticket is. The work is found by its content (`workflow-cli.sh work-present`), on the earliest line that holds it, so a line that was rebased since the
merge still answers. The pull requests of the ticket are listed from the repository, 1,000 at most: when that many come back, the one of the ticket may be beyond them, and the command says it cannot
tell (exit status 1) instead of moving the milestone alone.

| The work of the ticket                                                                                | What the command does                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none: no pull request, open or merged                                                                 | sets the milestone                                                                                                                                                                                                                                                                        |
| one open pull request, into another base than the line of the new milestone                           | **retargets** it to that line (`gh pr edit --base`, then reads the base back from the forge: only what the forge confirms is reported as done) and sets the milestone. A ready pull request is retargeted too, with a warning: the checks that ran against its old base are not run again |
| merged into a line that ships **after** the new milestone, as one squash commit                       | **applies it again** on a new branch of the new line, with a new **draft** pull request, then sets the milestone. The commit stays on the later line, where the cascade of the lines ([Keeping the lines current](#keeping-the-lines-current)) drops the second copy by content           |
| merged into the working branch, the release branch, or a line that ships **before** the new milestone | **refuses**: moving it later would ship it earlier than its milestone says. Revert it on that line through a pull request of its own, and apply it again on the new line through another                                                                                                  |

**Retarget.** The pull request must be of this repository, open, and the only one of the ticket (its head follows the delivery naming, `workflow.branchNaming`), and its base must be a line or the PR
target, never another ticket branch (a stack) or the release branch. Retargeting it must not change what it shows: the line it goes into must hold the commit the branch was cut from. Moving to a
**later** line that lacks that commit is refused with `sf workflow line sync` as the way out; moving to an **earlier** line from a branch that carries the commits of the later line is refused with the
`git rebase --onto origin/<line> <fork point> <branch>` and the `git push --force-with-lease=…` that the developer runs. **The command never rewrites a ticket branch.**

**Apply again.** Where the squash commit is found is read from content: the patch id of the whole diff of the merged pull request, among the commits the line took since the merge. A pull request
merged with a merge commit, or with several commits, has no such commit and is refused (`not-squashed`) with the `git cherry-pick -x` to run by hand. The commit is cherry-picked with `-x` onto the tip
of the new line **in a scratch repository, before anything is written**, so a conflict is found while nothing has changed (`conflict`, exit status 2, with the files and the commands to do it by hand).
The branch is named `<head of the merged pull request>-<version>` (`feature/42-thing-1.7.0`), so that every guard still finds the ticket's branch by its number. It is pushed with
`--force-with-lease=refs/heads/<branch>:` (an empty expected value: the push is refused if the branch exists, so nothing that exists is ever moved), never `--force`, and never to a line, the working
branch or the release branch. The new pull request is opened with `workflow-cli.sh create-pr <ticket> --draft --head <branch> --base <line>` from a detached checkout in the temporary directory, so
this checkout, its branch and its files are not touched.

**The ticket and its children.**

- A ticket that is closed or Done goes back to AI testing, so that the milestone gate counts it again: its work is in a pull request again. The milestone is set first, then the ticket is reopened:
  `workflow-cli.sh update-status` runs from a worktree of the temporary directory that has the new branch checked out at the pushed commit, because the guards of that status look at the branch they
  run on (from this checkout they would find the merged head next to the new branch, or another ticket's branch, and refuse). The adapter reopens a closed issue whenever the status it moves to is not
  Done, and the command reads the issue back: a step that leaves it closed has failed. A local branch of that name that this clone already has is used only when it is at the pushed commit, and is
  never moved. A refusal of that transition leaves the work, the milestone and the comment in place, and is reported with the command to run by hand: run the move again and it finishes the rest.
- On Jira, a ticket is reopened by its move to AI testing alone, and nothing is asked of GitHub issues. When the Jira workflow has no transition from Done to AI testing, the ticket goes there through
  Backlog and In progress. If Jira stops it on the way, the report says at which status it is: take it from there with `update-status`, since the ticket is open again and a new run leaves it where it
  is.
- The open children that land on the branch of the ticket (`nature:bundled-pr`) change milestone with it. The other children keep theirs and are listed: each has its own line.
- A comment on the ticket records the move. It is best effort: a comment that cannot be posted is a warning, not a failure.

**What stops it.** Every refusal prints what was found, what to do, and changes nothing:

| Code                     | When                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `epic`                   | the ticket is an Epic: it owns no work. Move its children                                                                                                                                        |
| `stream`                 | the ticket belongs to a stream, or the milestone to one: a stream is not a milestone line                                                                                                        |
| `target-missing`         | no open milestone is titled for the version (`workflow-cli.sh milestone create` makes it)                                                                                                        |
| `target-duplicate`       | two open milestones are titled for the version                                                                                                                                                   |
| `target-no-line`         | the milestone has no line on origin: create it (`sf workflow line create --milestone <version>`) or push it. A ticket with no work needs none                                                    |
| `several-pull-requests`  | the ticket has more than one open pull request, or one open besides merged ones: it cannot be told which carries the work. Merged ones alone are applied together, in the order they were merged |
| `stacked`                | the pull request goes into another ticket's branch, or into the release branch                                                                                                                   |
| `cross-repository`       | the pull request comes from a fork                                                                                                                                                               |
| `line-behind`            | the line it would go into lacks the commit the branch was cut from: bring the lines current first                                                                                                |
| `needs-rebase`           | the branch carries the commits of the line it was cut from, which the earlier line lacks: the rebase to run is printed                                                                           |
| `shipped-earlier`        | the work is on a line that ships before the new milestone: it would ship earlier than its milestone                                                                                              |
| `not-squashed`           | the merged work is not one squash commit of the line                                                                                                                                             |
| `branch-taken`           | a branch of that name is on origin and does not hold the work                                                                                                                                    |
| `conflict`               | the cherry-pick does not apply on the new line                                                                                                                                                   |
| `milestones-unsupported` | the ticket tool of the project has no milestones: there is none to move the ticket to. Move the work by hand                                                                                     |
| `milestones-unreadable`  | the milestones could not be read (a failed call, `--no-network`): it cannot tell                                                                                                                 |
| `unknown`                | git or the ticket tool could not tell (a fork point, a patch id, where the work is)                                                                                                              |

**A rerun finishes the rest.** Each step says what it did and each is idempotent: a pull request that goes into the line already, a branch that is on origin with the work, an open pull request from
that branch into the line, a ticket already in the milestone are all `already`. The work comes first: nothing that moves the ticket follows a step of it that failed (a ticket in the new milestone with
its work on the old line is the state this command exists to prevent), and the report says what is in place and what to do by hand.

**Exit codes.**

| Code | Meaning                                                                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The ticket is in the milestone and its work is on its way to the line (moved now, or already), or the command was a dry run that can go ahead                                            |
| `2`  | A rule refused it and nothing was changed (a cherry-pick that conflicts is found before anything is pushed)                                                                              |
| `1`  | The command was misused, it could not tell (and nothing was changed), or a step failed after another succeeded: the report says what is in place, and the same command finishes the rest |

**Who runs it.** The session or the developer. In Claude Code the command asks before it runs, `--dry-run` included, and the guard hook refuses a delegated agent every form but `--dry-run`: an agent
that finds a ticket in the wrong milestone reports which one and lets the developer decide. `workflow-cli.sh milestone assign` says, when it leaves an open pull request behind, that this command moves
both.

### Done and review on a line

A ticket whose pull request goes into a line is delivered when that pull request merges there, not only when it reaches the PR target. Two checks read it, and both ask the manifest and the ticket,
never the resolver: the line exists (the pull request merged into it), so the only question is whether it is the ticket's, and the GitHub Action that runs `sync-pr-review` has no `sf` CLI to ask.

**`update-status <ticket> Done`.** The PR-merged guard looks first for a pull request of the ticket merged into the PR target, as it always did, and then asks the ticket tool nothing more. Only when
there is none does it look at the ticket's own pull requests (a `feature/…` or `fix/…` branch of this repository) that merged into a line, and keeps one whose line is the ticket's:

| The ticket                                                                | The line it can be delivered into                                                                   |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| belongs to a stream (its label, or one of the milestones the stream owns) | the stream's branch (`workflow.branchNaming.stream`), and no other line                             |
| belongs to no stream and is in a milestone                                | the release line or the milestone line of that milestone's version, such as `rc-1.6.0` for `v1.6.0` |

The version of a milestone title and of a branch are read as the resolver reads them: one leading `v` is dropped, build metadata (`+build`) is ignored, and the rest must be a strict semantic version.
A branch that two patterns match, a stream that no `workflow.lines.streams` entry declares, and a branch named after no version are no line. The guard reads the milestone with `milestone of`, so a
ticket tool that cannot answer it cannot pass Done on a line (run `sf update` for the adapter).

A pull request merged into another ticket's line is refused, and the refusal names the pull request, the line, what the line belongs to and what the ticket belongs to:

```text
✗ Ticket #42 has no verified merged PR into its line — cannot transition to 'Done'. Its own pull requests merged into other lines:
  #333 merged into milestone/1.8.0: milestone/1.8.0 is the line of version 1.8.0, and the ticket is in the milestone v1.7.0 (version 1.7.0)
```

A label or a milestone that cannot be read refuses with that cause: a line is never taken for the ticket's on a guess. The refusal ends with the line that sends the agent back to the developer, who
alone applies an escape hatch.

**`sync-pr-review`.** The listener takes a line as a delivery target, like the PR target. A pull request into a line that leaves draft moves its ticket to In review, and one that merges moves it to
Done through the guarded `update-status` above. The rules of a target that is not the default branch apply unchanged: the body carries one line `Resolves #<ticket>` per ticket (or `Part of #<ticket>`
for a partial delivery), and the head names the ticket. A pull request into a branch that is none of the PR target, the release branch or a line is still rejected, and the rejection names the line
patterns (`rc-{version}`, `milestone/{version}`, `stream/{name}`, or what `workflow.branchNaming` says).

**The release ticket of a line.** A release line (`rc-1.6.0`) takes late fixes through other tickets' pull requests. Their commits name their own tickets, so they used to tie the RC branch to those
tickets as well and leave the release ticket ambiguous. The tickets of the pull requests merged into the RC branch itself no longer count towards that tie, whether they were merged, squashed or
rebased; a commit pushed straight onto the branch still does.

**Limits.**

- A pull request that resolves several tickets into a line moves the ticket of its branch only. The others are refused by name in the summary and the check fails, because the guards find a ticket's
  own pull request by its branch: deliver each with a pull request of its own.
- A line brought onto another delivers no ticket. `sf workflow line sync` keeps the lines current by pushing them, with no pull request at all
  ([Keeping the lines current](#keeping-the-lines-current)); the landing of a milestone line or a stream on the working branch is a pull request that delivers no ticket either
  ([Landing a line](#landing-a-line)): the review check validates it and the merge check skips it, each with a notice, and the release branch merged back is skipped the same way.
- The Action runs the workflow CLI of the branch the pull request goes into. A line cut before this update therefore runs its own older CLI, which still refuses Done on a line: bring the line up to
  date with the working branch (`sf workflow line sync`), or run `update-status <ticket> Done` from a checkout that has the new CLI.

### Landing a line

When the milestone before a line has shipped, the line is the next one to reach the working branch: its commits become the working branch's, and its own branch is not needed any more.
`sf workflow line land` does the part that is not a merge, and stops where the merge is the developer's.

```bash
sf workflow line land 1.7.0                  # bring milestone/1.7.0 current, open its landing pull request and wait; run it again after the merge
sf workflow line land milestone/1.7.0        # the same, naming the branch (a version, with or without the v, or a branch name)
sf workflow line land --stream skylode       # a stream is brought back the same way, outside the release order
sf workflow line land 1.7.0 --ticket 1440    # name the ticket in the title of the landing pull request
sf workflow line land 1.7.0 --dry-run        # read everything and print the plan: nothing is rebased, pushed, opened, retargeted or deleted
sf workflow line land 1.7.0 --timeout 30     # seconds each call to the ticket tool and to the GitHub API may take, 1 to 600 (default 15; 30 at least for the GitHub API)
```

**The command never merges.** The working branch is protected by a ruleset that wants a pull request, and a merge is the developer's. So a landing takes two runs, with the merge between them:

1. **First run.** It updates the line on the working branch (a plain rebase, or the working branch merged into the line when `workflow.lines.sync` is `merge`), pushes the line with a lease, opens a
   **draft** pull request from the line into the working branch, and stops with exit status 0: `Line land: <line> waits for the merge of #N`. The report prints the command to merge it,
   `gh pr merge <N> --merge` or `--rebase` according to `workflow.lines.land` (the GitHub button keeps the last method used, so it is named). Run the local pipeline on the line, take the pull request
   out of draft, and merge it.
2. **Second run.** The command finds that the line is on the working branch, retargets every open pull request that still goes into the line to the working branch, one by one and read back from the
   forge, deletes the line on origin, and removes a stream from `workflow.lines.streams` of **this checkout**, without committing it. Then it says which lines are left, in order.
3. **A third run** finds the line gone and the landing on the working branch, and answers `already`.

**The release order is asked of the first run only.** An open milestone before the line, an open release line and a stream that owns an open milestone stop the preparation of a landing. Once the line
is on the working branch the merge is done: a release line cut or a milestone closed since then does not keep the second run from retargeting and deleting the line, which the lease protects.

**What counts as landed.** The tip of the line is on the working branch, or a merged landing pull request put it there (its merge commit is on the working branch, and its head is the tip of the line,
or the line holds every patch of it by content). **Patches that are on the working branch with no merged pull request to say how they got there are no landing**: they may have been cherry-picked by
hand, or be the same change made twice. The command prepares the line as it is (no rebase, which would leave nothing of it), opens the landing pull request, and never deletes the line on that guess:
merge the pull request or close it. **A name outlives a line**: a merged pull request counts for a line only when its merge commit is not inside it, so a stream or a milestone line that landed, was
deleted and was cut again from the working branch under the same name is a new line to land, not one that grew after its merge, and not a declaration of the manifest to remove.

**How the line reaches the working branch** is `workflow.lines.land` ([Line settings](#line-settings)). The command accepts what it finds, and warns when it differs from the setting:

| `land`            | What the merge of the landing pull request does                                                                                        | How it is recognized                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `merge` (default) | One merge commit on the working branch, which `git revert -m 1` undoes at once. The line is up to date first, so the merge is clean    | The tip of the line is the second parent of a merge commit of the working branch                                            |
| `rebase`          | The working branch takes the commits of the line, in a linear history: it fast-forwards to the rebased line, or the forge replays them | A merged pull request put the line there, and every patch of it is on the working branch, by content, with other commit ids |
| (a squash)        | One commit that holds the whole line. Not what the setting asks for: the history of the line is lost, and the warning says so          | The merged pull request had the tip of the line as its head, and no patch is there one by one                               |

A merge commit is accepted under `rebase` and a rebase under `merge`: a plain rebase would flatten a merge commit, so the command never rebases with `--rebase-merges`, and it does not ask the
developer to redo a merge that is done.

**What it refuses.** Every refusal prints what was found and what to do, and changes nothing:

| Code                     | When                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `not-a-line`             | the argument is no version, no stream name, and no branch of a line of this project (it matches no milestone, stream or release pattern)                                                                                                                                                                                       |
| `working-branch`         | the argument is the working branch: it is where a line lands                                                                                                                                                                                                                                                                   |
| `release-line`           | the argument is a release line: a release ships through its release pull request into the release branch, never through a landing, and its work comes back with the sync-back pull request                                                                                                                                     |
| `line-not-on-origin`     | the line is not on origin and no merged pull request landed it on the working branch (the command looks for one): publish the line if it exists in this clone only, or check the name                                                                                                                                          |
| `error-issue`            | the resolver found an error in the lines (a pattern overlap, due dates it cannot order): fix it first, `sf workflow line list` names the remedy                                                                                                                                                                                |
| `milestones-unsupported` | the ticket tool of the project has no milestones: the release order cannot be known                                                                                                                                                                                                                                            |
| `milestones-unreadable`  | the milestones could not be read (a failed call, `--no-network`): it cannot tell                                                                                                                                                                                                                                               |
| `milestone-missing`      | no open milestone is titled for the version                                                                                                                                                                                                                                                                                    |
| `milestone-duplicate`    | two open milestones are titled for the version                                                                                                                                                                                                                                                                                 |
| `milestone-of-stream`    | the milestone belongs to a stream: land the stream with `--stream`                                                                                                                                                                                                                                                             |
| `earlier-milestone-open` | **a milestone before it in the release order is still open**: land the line once that version has shipped and its milestone is closed (the order is the resolver's: due date, then version)                                                                                                                                    |
| `release-line-open`      | a release line is open: a release ships before a milestone line lands                                                                                                                                                                                                                                                          |
| `release-not-synced`     | the release branch holds commits the working branch lacks: the release that shipped is not merged back. Merge the sync-back pull request first, with a merge commit                                                                                                                                                            |
| `release-sync-unknown`   | git could not say whether the release branch is merged back                                                                                                                                                                                                                                                                    |
| `stream-milestone-open`  | a stream still owns an open milestone: it has work in flight                                                                                                                                                                                                                                                                   |
| `protection-refuses`     | a ruleset refuses the push of the final update: force pushes when it is a rebase (let the line accept a force push with a lease, or set `sync` to `merge`), or any push when it is a merge (a rule that restricts updates, wants a pull request or a linear history). The refusal names the ruleset, before anything is pushed |
| `deletion-refused`       | a ruleset forbids deleting the branch of the line: the landing would end with a line that cannot go. It names the ruleset                                                                                                                                                                                                      |
| `moved-after-merge`      | the line has commits that were pushed after its landing pull request was merged: deleting it would lose them. Open a new landing pull request, or recover them by hand                                                                                                                                                         |
| `forge-unread`           | the pull requests of the line could not be read (`gh` failed, or more than 100 answered and the list is cut): it cannot tell whether it landed. Exit status 1                                                                                                                                                                  |
| `ancestry-unknown`       | git could not say how the line and the working branch relate (a missing object, a failed command): run `git fetch origin` and again                                                                                                                                                                                            |
| `default-branch-unknown` | the default branch of origin is unknown: the list of branches that are never pushed to would be missing a name                                                                                                                                                                                                                 |
| `shallow-clone`          | this clone is shallow: it does not hold the history of the lines (`git fetch --unshallow`)                                                                                                                                                                                                                                     |
| `git-too-old`            | git is older than 2.29, which the command needs to bring the commits of the final update into this clone                                                                                                                                                                                                                       |

**Where the work is done, and what is pushed.** The final update is made in a scratch repository, as `line sync` does it: this checkout, its branch, its index and its local branches are never touched,
and no hook runs. The line is pushed with `--force-with-lease=refs/heads/<line>:<commit>` on the commit that was read, a fast-forward in merge mode, never `--force`. The deletion is the push of an
empty source, `:refs/heads/<line>`, under the lease of the commit the command checked: a line that moved since is refused, not deleted. The working branch, the PR target, the release branch, the
default branch of origin and the release lines are on the list that no option lifts. The forge is the one of origin's URL, named on every call, and nothing here reaches a merge endpoint. **A local
branch of the line is left where it is**, and the report names the command to delete it.

**The pull requests of the tickets.** The open pull requests into the line are listed in the plan. After the merge, each is retargeted to the working branch and its base read back from the forge. A
rebased line no longer holds the commits those branches were cut from, so their branches **need a rebase** onto the working branch: the report says so. A retarget that fails stops the deletion (exit
status 1) and a rerun finishes it: the line is never deleted while a pull request still goes into it. Right before the first retarget the command asks origin where the line is now (`git ls-remote`): a
line that someone pushed to since it was checked stops the run (exit status 1) before any pull request is moved. The pull requests into the line are listed once more right before the deletion, and one
opened meanwhile is retargeted with the others. **A retarget is not undone** when a later step fails: those pull requests stay on the working branch, and the report says so. The tickets of those pull
requests are not touched here: each reaches Done when its own pull request merges, on the working branch.

**The landing pull request delivers no ticket.** Its title is `chore: land <line> on <working branch>` (`chore(#N): …` with `--ticket`), and its body holds no `Closes`, `Fixes` or `Resolves` line and
no ticket number. The review check of the workflow validates it without moving a ticket (`Validated line landing pull request; no ticket transition is required.`) and **refuses one whose body holds a
closing line**; the merge check skips it with a notice. A pull request from a line into another line is not a landing, and is left to the cascade as before.

**A rerun finishes the rest.** Each step says what it did and is idempotent: a line that is current is `already`, a landing pull request that is open is reused, a pull request that goes into the
working branch already is `already`, a line that is gone is `already`. The deletion comes last, and only after every retarget succeeded.

**Exit codes.**

| Code | Meaning                                                                                                                                                                                                                             |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The landing pull request is open and waits for the merge, or the line landed and is deleted (or was), or this was a dry run that can go ahead                                                                                       |
| `2`  | A rule refused it and nothing was changed (a milestone before it is open, a release line is open, the release is not merged back, a rule of the forge refuses the push or the deletion, the line grew after its merge)              |
| `1`  | The command was misused, it could not tell (the forge, the milestones, the history), the final update conflicts, or a step failed after another succeeded: the report says what is in place, and the same command finishes the rest |

**A conflict in the final update** stops the first run with exit status 1 before anything is pushed: the report names the files and the commands to resolve it by hand (a scratch repository holds no
state, nothing is left to clean up). Fix it where you work, push the line, and run the command again.

**Who runs it.** The session or the developer. In Claude Code the command asks before it runs, `--dry-run` included, and the guard hook refuses a delegated agent every form but `--dry-run`: an agent
that finds a line that is done reports which one and lets the developer decide. After a landing, `sf workflow line sync` brings the next line onto the new working branch.

## Tool support

| Adapter         | v1 contract                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Projects | Complete: issues, native children, status fields, milestones, PR guards and merge evidence                                                   |
| Jira            | In part: tickets are created and go through the statuses with their guards; [what works today](/skills/tool-skills#what-works-on-jira-today) |
| Linear          | Experimental: issue operations exist, full contract parity is not guaranteed                                                                 |
| Notion          | SRS/documentation backend, not a complete v1 workflow tracker                                                                                |

Run `sf status --agent-friendly --no-network` to inspect declared configuration without claiming that credentials or network access work. Use an explicit connection check only when the task needs the
external service.

## SRS drafting tickets

Specification drafting is not code delivery. Tickets labelled `srs:drafting`, `srs:update` or `srs:new` stay in the board's In progress column and follow:

```text
AI draft → Human review → Spawning → Done
```

Use `workflow-cli.sh transition-drafting`; the CLI rejects code-path transitions for these tickets.

## Escape hatches

A guard refusal means a condition or a piece of proof is missing; the answer is to supply it. For the rare case where a guard is wrong or cannot be satisfied, the scripts accept a few explicit escape
hatches. They are yours to apply, not the agent's: set a variable inline for one command only, never with `export`, with `SF_WORKFLOW_BYPASS_REASON="<why>"` beside it. `update-status` then prints a
warning naming the variable and records it, with the reason, as a ticket comment; add the evidence to that comment. A refusal does not tell a coding agent how to get past the guard: it names the next
legitimate command and sends the agent back to you, and a hook refuses the agent that sets a hatch anyway ([below](#who-applies-a-hatch)).

| Hatch                                                                                      | What it switches off                                                         |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `SF_WORKFLOW_BYPASS_SRS_GUARD=1`                                                           | Keeps `srs:*` tickets off the code-path statuses                             |
| `SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1`                                                    | Requires a `complexity:` label to leave Backlog                              |
| `SF_WORKFLOW_BYPASS_NATURE_GUARD=1`                                                        | Routes by `nature:*` (Human testing, In review, bundled-PR to Done)          |
| `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1`                                                     | Requires a `ui` ticket's mockup validation before In review or Human testing |
| `SF_WORKFLOW_BYPASS_CHILDREN_GUARD=1`                                                      | Requires every native child to be Done before the parent                     |
| `SF_WORKFLOW_BYPASS_BUNDLED_PARENT_GUARD=1`                                                | Requires a verified, non-Epic native parent for a bundled-PR child           |
| `SF_WORKFLOW_BYPASS_PUSHED_GUARD=1`                                                        | Requires the ticket work to be committed and pushed before AI testing        |
| `SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD=1`                                                  | Requires a matching open PR (draft or ready) for Human testing and In review |
| `SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1`                                                     | Requires a verified merged PR before Done                                    |
| `SF_WORKFLOW_BYPASS_BRANCH_GUARD=1` on `git commit` or `git push`                          | The git hooks' branch guard: work lands on a branch the workflow names       |
| `--bypass-srs <reason>` on `create-ticket`, `create-subtask`, `create-epic`                | Rule 8: a ticket of no exempt kind comes from the SRS spawner                |
| `--bypass-reason <text>` on `srs-cli.sh spawn`                                             | Sets the `--bypass-srs` reason of spawned tickets; disables no check         |
| `--skip-local-ci "<reason>"` on `create-pr`, `ready-pr`, `update-status … "Human testing"` | Requires the local CI statuses to be green on the head commit                |
| `SF_CACHE_BUST=1`                                                                          | Not a guard: refetches the cached board schema                               |
| `SF_DISABLE_SRS_HOOK=1`                                                                    | Not a guard: silences the SRS intent-detector reminder                       |

Rule 8 needs no hatch for a ticket of an exempt kind: by default a bug (type `issue`, or `--complexity bug`) and an internal task (`task --internal`, which puts the `internal` label on it), which the
CLI records on the ticket as `srs-exempt: <kind>`. The developer sets the exempt kinds with `sf srs ticket-gate exempt <bug|internal-task|task...|none>`; `sf status` prints them. A story and an epic
are never exempt. The `internal` label is not a nature label: any session may set it, and it skips no testing step (only the developer's `nature:internal` does, on a workflow with Human testing).

Nor does rule 8 need a hatch for a ticket that drafts or amends the SRS: `create-ticket task "<title>" --drafting <new|update>` (and `create-subtask … --type task --drafting <new|update>`) creates it
with its `srs:new` or `srs:update` label and a body that says it drafts the SRS, whatever the exempt kinds are. The label puts it under the drafting guards from its creation: it moves with
`transition-drafting`, `update-status` refuses it every testing and review status, and its spawning phase files the delivery tickets.

`--bypass-srs` and `--skip-local-ci` carry a mandatory reason. The reason is the record: choose a grep-able token such as `meta-srs-tooling`. `--bypass-srs` posts it on the created ticket and
`--skip-local-ci` writes it on the pull request (or on the ticket when no pull request can carry it). The legitimate and illegitimate uses of each hatch, and the record to leave, are in
`.claude/skills/sf-workflow/escape-hatches.md` in every project that installs the workflow.

### Who applies a hatch

An escape hatch is your decision, and so is every choice a guard protects: whether a ticket skips Human testing, whether a pull request is ready, whether it merges. A `PreToolUse` hook, written into
`.claude/settings.json` and `.codex/hooks.json` by `sf new`, `sf update` and `sf agents refresh`, refuses an agent's Bash call before it runs (and PowerShell on Claude Code). It refuses, in the main
session as well as in a delegated agent:

- a `SF_WORKFLOW_BYPASS_<X>=…` assignment in front of a command, in `export`, `env`, `bash -c` or `eval` (the reason variable alone is not refused);
- `--skip-local-ci` given to `workflow-cli.sh`, to `github-pr-cli.sh` (the code-host script the pull request commands run through) or to `github-projects-cli.sh`;
- `nature:internal` or `nature:bundled-pr` put on a ticket with `gh issue edit` or `gh api`;
- a `SF_WORKFLOW_ROUTED=…` assignment, in the same places as a bypass variable: `workflow-cli.sh create-ticket | create-subtask | create-epic` applies the rules of creation (rule 8 among them) and
  then hands the board script that one variable for that one call, so that the board script refuses a creation that did not go through them. It is no secret and no security boundary; nobody else sets
  it. The hook reads `printf -v` and `read` into it, and a wrapper such as `env`, `script`, `watch` or `arch`; a script file that sets it is out of the hook's reach. `workflow-cli.sh update-status`
  gives it for a move too, with `SF_WORKFLOW_SYNC_MOVE` when a pull request sync makes that move: that variable is refused the same way.

For a **delegated agent** only (an agent id in the event, or a working directory under `.claude/worktrees/` or `.codex/worktrees/`) it also refuses `sf agents delegation allow|decline|clear`,
`ready-pr` (whether it is called through `workflow-cli.sh`, `github-pr-cli.sh` or the shim of `github-projects-cli.sh`) and `gh pr ready`, `gh pr merge`, `create-ticket … --nature internal` (through
`workflow-cli.sh` or `github-projects-cli.sh`), `workflow-cli.sh decide`, your decision on a spike, `workflow-cli.sh spike revive`, which takes it back, and `workflow-cli.sh spike convert`, which
turns a ticket into a spike. The same calls from the primary checkout are allowed. The scripts add a second barrier that does not depend on the hook: `update-status`, `create-pr`, `ready-pr`,
`draft-pr` and `local-ci-gate` refuse a hatch, `--skip-local-ci` and `ready-pr` themselves when they run in a delegated worktree, each of the three scripts on its own, and `decide`, `spike revive` and
`spike convert` refuse to run there.

You apply a hatch from the primary checkout, in either of two ways:

- **Claude Code:** type the command in the session with a leading `!`. It runs directly, without going through the agent's Bash tool, so the hook does not fire, and its output joins the conversation.
  `! SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 SF_WORKFLOW_BYPASS_REASON="hotfix a1b2c3d pushed directly" .claude/skills/sf-workflow/workflow-cli.sh update-status 42 Done`. The script still posts the
  bypass comment.
- **Any host:** your own terminal, at the root of the primary checkout. `update-status` and `local-ci-gate` find the ticket's worktree or pull request from there.

Nature labels are added by you on GitHub, or with `!` in Claude Code.

The same hook also keeps an agent to **one plain command per shell call**, which `AGENTS.md` asks of it. A host cannot analyse a line that chains commands (`&&`, `;`, `||`, a newline), substitutes the
output of one into another (`$(…)`, backticks), loops, runs an inline script (`node -e`, `python3 -c`, `bash -c`, `eval`) or writes a file through a heredoc, so it asks you for a permission on every
such call, even when each command in it is allowed. The hook refuses the line and names the split to make, so the agent rewrites its call instead of asking you. That is not an escape hatch: nothing is
left for you to apply. It is on by default (`modules.harness.guard.shellShape` is `refuse` when nothing is recorded, and `sf update` writes nothing), and which mode a project uses is your decision:
`sf agents shell-guard warn` makes the hook warn the agent without refusing (the host's own permission prompt still applies), and `sf agents shell-guard off` stops reading the shape of a line. The
refusal of an escape hatch, a nature label and a delegated merge holds in every mode. Claude Code does not ask about `git commit -m "$(cat <<'EOF' … EOF)"` or
`gh pr create --body "$(cat <<'EOF' … EOF)"` with a single-quoted delimiter (measured on 2.1.325), so the hook leaves those two forms alone on Claude Code; on Codex, and for any other command, text
goes through a file (`git commit -F <file>`, `--body-file <file>`). The details, the table of constructs and the measurement are in
[`sf agents guard`](/cli/sf-agents#a-shell-line-that-is-not-one-plain-command).

The hook is a guardrail against the ordinary path the refusals used to teach, not a security boundary: it reads the command the agent wrote, covers the Bash tool only, and fails open (no CLI, an old
CLI or a payload it cannot read lets the call through). `sf status` says so on its `routing:` line (`guard enforced`, `guard declared`, `guard hook missing`…) and warns when the hook cannot work.
Claude Code reads its settings when a session starts, so a running session keeps its old hooks until it restarts. Codex runs a project hook only once the `.codex/` layer and the hook are trusted:
after `sf update`, review and trust the guard with `/hooks`. See [`sf agents guard`](/cli/sf-agents#the-guard-hook).

## Continue

- [Team 7-status reference](/workflow/7-status-system)
- [Complexity system](/workflow/complexity-system)
- [GitHub Projects integration](/workflow/github-integration)
- [Connect your tools](/features/your-tools)
- [CLI or assistant setup](/getting-started/setup-paths)
