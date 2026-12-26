---
name: sf-workflow
description: "Development workflow of this project (SaaSFoundry Solo): ticket statuses and their guards, complexity labels (bug, low, medium, complex), branches and pull requests, driven through workflow-cli.sh. Read it before any ticket status change. Triggers on \"workflow status\", \"check workflow\", \"what should I do\", \"next step\", \"workflow help\", \"current status\", \"complexity\", \"detect complexity\"."
---

## Execution capabilities

A skill may name tools or hooks that another host lacks: read them as capabilities, and do not
assume Claude Code hooks, tool permissions or credentials transfer. Run preconditions
explicitly, and stop to report a missing capability when no equivalent exists. Delegate natively
when the host can and delegation is authorized, otherwise execute the same steps sequentially: a
sequential self-review is not an independent review, so report that limitation and retain any
required human review. The
project manifest and workflow rules take precedence over generic skill examples, including branch
names, commit formats, staging, pushing and approval requirements. When a guard refuses a
command, report it and ask: an escape hatch is the developer's to apply, and a hook refuses an
agent call that sets one (`escape-hatches.md` of the workflow skill lists them).

Before you delegate or open a worktree, follow "Session orchestration and delegated ticket delivery" and "Parallel implementation and Git worktrees" in the project instructions (`AGENTS.md`), and read the `delegation:` line of `sf status --agent-friendly --no-network`.

# Workflow SaaSFoundry Solo

The lifecycle of a ticket on GitHub Projects, driven by `.claude/skills/sf-workflow/workflow-cli.sh`. Statuses, branch names and the working branch come from `.saasfoundry.json` → `workflow`
([manifest schema](../../../.claude/docs/manifest-schema.md)), never from memory.

## Move a ticket

1. **Read the status.** `workflow-cli.sh status <ticket>` prints the status of the ticket and its document: read all of it and follow it (`workflow-cli.sh next <ticket>` names the next status). Done
   when you can state its exit conditions.
2. **Settle the complexity** before the ticket leaves Backlog: `workflow-cli.sh detect-complexity <ticket>` suggests a level (`bug`, `low`, `medium`, `complex`), the developer decides, and
   `workflow-cli.sh retag <ticket> <level>` records it. Done when the board adapter (`sf-tool-<tool>/<tool>-cli.sh`) prints it with `get-complexity <ticket>`. More complexity means more rigor; each
   level is a YAML profile, documented in [complexity/README.md](complexity/README.md).
3. **Move it** with `workflow-cli.sh update-status <ticket> "<status>"` once the document's exit conditions hold, one status at a time. Relay the `▶ AI` / `⏳ Dev` banner it prints. Done when the CLI
   prints the new status.
4. **A guard refuses the move?** Satisfy it with the command it names ("Guards"). When you cannot, stop, report the refusal and ask the developer.

The statuses, each with its document to read before acting:

1. **Backlog** (GRAY) — Read `statuses/1-backlog.md` for full description
2. **In progress** (BLUE) — Read `statuses/2-in-progress.md` for full description
3. **AI testing** (PURPLE) — Read `statuses/3-ai-testing.md` for full description
4. **In review** (PINK) — Read `statuses/4-in-review.md` for full description
5. **Done** (GREEN) — Read `statuses/5-done.md` for full description

## Guards

`update-status` enforces these.

- **Complexity guard**: refuses any target but Backlog on a ticket with no `complexity: *` label. `sf-epic`, `sf-spike` and `srs:*` tickets are exempt, and it fails open when labels cannot be read.
  `retag` satisfies it (step 2); `detect-complexity` only suggests.
- **Pushed-commits guard**: refuses `→ AI Testing` while tracked changes, or commits `origin` lacks, remain in the checkout that holds the ticket's work (untracked files only warn). Commit, then
  `git push`.
- **Nature guard**: refuses `→ In Review` from AI Testing when the workflow declares a Human Testing status and the ticket is not `nature:internal` (the default goes through Human Testing); a workflow
  without that status (Solo) asks for no label. It refuses `nature:bundled-pr` there, and `→ Done` from AI Testing is for `nature:bundled-pr` only ("Nature axis").
- **PR-state guard**: refuses `→ Human Testing` without an open draft PR and `→ In Review` without an open non-draft PR; an unknown PR state blocks both ("Draft PR lifecycle").
- **Local CI guard**: refuses `create-pr` without `--draft`, `ready-pr` and `→ Human Testing` while the required local CI statuses are not green on the exact head of the PR. The AI Testing document
  says how to make them green; `workflow-cli.sh local-ci-gate <ticket>` runs the same check on its own.
- **UI mockup guard**: refuses a `ui` ticket without a complete validation record on its way to the developer's review: `record-ui-validation` ("UI mockup gate").
- **SRS guard**: refuses a testing or review status for a ticket labelled `srs:*`, and fails open when labels cannot be read: `transition-drafting` ("SRS handoff").
- **PR-merged guard**: refuses `→ Done` without a matching PR verified merged into the working branch (Epics and verified `nature:bundled-pr` children own none), and a parent or an Epic whose native
  children are not all `Done`.

A guard refuses and the command it names does not fix it: stop, report the refusal and ask the developer. The escape hatches (the `SF_WORKFLOW_BYPASS_*` variables, `--bypass-srs`, `--bypass-reason`,
`--skip-local-ci`) are the developer's to apply: an agent never sets one, and a guard hook refuses an agent's Bash call that sets one, labels the nature of its own ticket or (for a delegated agent)
merges or marks a pull request ready. [escape-hatches.md](escape-hatches.md) catalogues what each switches off, when it is legitimate, the record to leave and how the developer applies it.

## Nature axis

The `nature:*` label is the developer's alone to set. It chooses the route after AI Testing:

- `nature:user-facing` (the default when a ticket has no `nature:*` label): `AI Testing → Human Testing → In Review → Done`.
- `nature:internal` (refactor, scaffolding, internal tooling, documentation): `AI Testing → In Review → Done`.
- `nature:bundled-pr`: a child whose one atomic commit lands on its delivery parent's branch and that has no PR of its own: `AI Testing → Done`. The manual validation happens on the delivery parent's
  PR, once its children are validated.

A workflow that declares no Human Testing status (Solo) has no testing step to skip: `AI Testing → In Review` needs no label, whatever the ticket is, and the pull request review is the human gate. The
axis then matters for `nature:bundled-pr` only.

## UI mockup gate

A ticket labelled `ui` (the marker of a user-interface change, set by the session or the developer) is validated on a mockup before its visual work reaches the developer's review ("UI mockup guard").

A ticket carries the `ui` label: read [reference/ui-gate.md](reference/ui-gate.md) for the commands (`set-ui`, `record-ui-validation`, `get-ui-validation`), the record format and "Working a `ui`
ticket", which is how the agent that holds the ticket works.

## Ticket hierarchy

- **Epic** (issue type `sf-epic`): groups delivery parents and owns no branch, commit or PR. Its status is derived: the first native child entering `In progress` brings it there (through `Ready` on a
  board that declares it), the last child reaching `Done` brings it to `Done`. It never enters testing or review and may span several milestones.
- **Spike** (`sf-spike`): an idea to explore, no branch, PR, test or review.
- An idea comes up (it opens a spike before any draft, plan or code), or you open, resume or discuss a spike: read [reference/spikes.md](reference/spikes.md).
- **Delivery parent** (Story, Task or Issue): owns a branch and a PR. When several deliverables must ship in one PR, make their immediate parent a delivery parent; the Epic only groups it.
- **Child ticket**: a native sub-issue made with `workflow-cli.sh create-subtask <parent> "<title>"`. A normal child owns its branch and PR; a `nature:bundled-pr` child lands one atomic commit on the
  parent's branch.

Close each child as it lands: a normal child reaches `Done` after its own PR is verified merged, a bundled child after its commit is validated on the parent's branch. Check that the board adapter's
`get-ticket <child> --json` says `CLOSED` before the next sibling; never batch closures. A parent or an Epic reaches `Done` only when its `list-incomplete-children <N>` returns `[]`.

## One agent per ticket

A ticket between In progress and Done stays with its one agent until Done, hand-backs included. Several tickets may be in flight when each has its own agent and worktree; the session never stops
delivering one ticket to start another. With delegation `declined` or unavailable, drive the current ticket to Done before claiming another, unless the developer asks to pause.

## Delegating work

You hand a ticket or a step to another agent (task kind, `sf agents route`, the brief, hand-backs, the `SF-DELEGATION` line): read [reference/delegation.md](reference/delegation.md), which holds
"Delegation routing", "Delegated ticket delivery" and "Measured delegations".

## SRS handoff

A ticket that needs requirements (US, UR, FR, DS, TC) goes to the `sf-srs` skill (`.claude/skills/sf-srs/SKILL.md`), which picks the backend from `.saasfoundry.json` → `tools.srs.backend`. Write SRS
pages through `.claude/skills/sf-srs/scripts/srs-cli.sh`, never by hand; `srs-cli.sh validate` smoke-tests the backend adapter.

A ticket labelled `srs:drafting`, `srs:update` or `srs:new` stays in the `In progress` column and moves through its own phases with
`workflow-cli.sh transition-drafting <ticket> <ai-draft|human-review|spawning|done>`, never `update-status`. Each phase has a document:

- `statuses/2a-ai-drafting.md` — AI drafter runs against the configured backend
- `statuses/2b-human-review.md` — spec owner reviews and approves
- `statuses/2c-spawning.md` — children land in Backlog, drafting ticket reaches Done

Stories under an SRS Epic come from the spawner, never from hand-written tickets:
`workflow-cli.sh transition-drafting <parent> spawning --epic <feature> [--version <version>] [--milestone <release>] --reconciliation-plan <path>`. Preview with `--dry-run`, then rerun the same
command without it. An `srs:update` ticket takes no plan and files one amendment Story. With `tools.srs.backend` set, the three creation commands exit 2 unless the ticket drafts the SRS
(`task --drafting <new|update>`) or its kind is exempt (`sf srs ticket-gate`; default: a bug, type `issue` or `--complexity bug`, and a `task --internal`, logged as `srs-exempt: <kind>`), both without
a hatch, or the developer passes `--bypass-srs <reason>` ([escape-hatches.md](escape-hatches.md)).

A conversation turn that details or changes a requirement follows `sf-srs` → "Conversational eval hook"; an idea opens a spike first ("Ticket hierarchy").

## Draft PR lifecycle

Every delivery ticket gets its pull request **as a draft, at the latest during AI Testing** (`workflow-cli.sh create-pr <ticket> --draft`; opening it at the first push is fine, and a retry reuses the
existing PR without changing its draft state). Keep the test plan and results on it.

Who takes it out of draft depends on whether the ticket's route has a Human Testing step:

- **With Human Testing** (the workflow declares the status and the ticket is not `nature:internal`): **the developer**, with the **Ready for review** button, after Human Testing and once you have
  pushed the non-regression tests. The click is the approval, and the review listener moves the ticket to In Review. Ask for the click and never run `ready-pr` yourself, even after the developer
  approves.
- **Without Human Testing** (the workflow has no such status, or the ticket is `nature:internal`): **you**, at the end of AI Testing once the report is posted and every check is green:
  `workflow-cli.sh ready-pr <ticket>`, then `update-status <ticket> "In review"`.

Without the review listener (another tool, or no `SF_PROJECTS_TOKEN`), move the ticket to In Review only once the developer has taken the PR out of draft. `draft-pr <ticket>` returns a ready PR to
human retesting. A delegated agent stops at the green report with the PR still a draft: the session makes the transition for the route. `create-pr` writes a body line that reads exactly
`Resolves #<ticket>`: keep it as it is when you edit the description. A pull request to a branch other than the default one links its ticket only through that line, and `sync-pr-review` refuses the
event, naming the reason, when the line is missing, repeated for the same ticket or extended (`Resolves #7 — summary`). A pull request that delivers only part of a ticket that must stay open replaces
it with a line that reads exactly `Part of #<ticket>`, naming the branch ticket: the listener then moves nothing and leaves a notice. The pull request that completes the ticket carries the `Resolves`
line.

Several tickets in one PR, a stacked PR, a release ticket or the review listener: read [reference/pull-requests.md](reference/pull-requests.md).

## Other commands

- Create a ticket on the board, in Backlog, typed and complexity-labelled: `workflow-cli.sh create-ticket task "<title>" --complexity low`, `create-subtask` (above) or `create-epic "<title>"`.
  `ticket-rules.sh` runs first, whatever the tool (rule 8, what a ticket cannot be, a child's milestone); the board script refuses a creation made without it. Other commands route to the tool skill
  the manifest names (`.claude/skills/sf-tool-github-projects/SKILL.md`).
- An empty repository has no branch to start from and no PR to merge: `workflow-cli.sh bootstrap <ticket>` commits the setup on the main branch, creates the working branch and closes that first
  ticket. The Done guard accepts only the ticket the repository's single root commit names.
- A release scope is a milestone: `workflow-cli.sh milestone create|list|show|scope|assign|associate`. A version is associated to a release, never equal to it: one milestone per release, many SRS
  version pages may point at it. A milestone blocks only its line's freeze or release (`sf workflow line gate`).
- Before a command expected to take more than ~5 seconds (suites, builds, hooks, Docker), say in one sentence what runs and for how long. Over ~60 seconds, run it in the background and stream its
  progress markers (`tail -f <log> | grep -E --line-buffered "PASS|FAIL|\[sf-progress\]"`), then report the outcome with numbers.

## Where this sits in a new project

This skill carries phases 5 to 7 (create the tickets, base setup, features) of the zero-to-project flow that `tool-saasfoundry` maps ("The zero-to-project flow"). On a resumed session, run
`tool-saasfoundry`'s `scripts/recap.sh` before assuming a phase: it reads the manifest and the board, never the chat history.
