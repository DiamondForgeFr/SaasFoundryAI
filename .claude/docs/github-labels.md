# GitHub Labels — Feedback Loop and SRS Workflow

The SaaSFoundryAI upstream repository (`DiamondForgeFr/SaasFoundryAI`) and every generated project expects the labels below to exist. They're used for issue classification, dedup search, voting
filters, and to let `sf-srs` detect drafting / update / creation events on the board.

> **Auto-provisioning** — `sf new` creates the workflow guard labels (`complexity:*`, `nature:*`, and `srs:*` when an SRS backend is configured) automatically and idempotently, right after writing the
> manifest, whenever the workflow tracker is GitHub Projects: `--profile harness` on the repository it runs in, `--profile full` on the monorepo or on both multirepo repositories. Its summary reports
> the labels it created, or why it could not (no GitHub remote yet, `gh` not authenticated). The canonical catalogue lives in `src/installers/harness-provisioning.ts` (`buildWorkflowLabels`); the
> tables below mirror it. The manual `gh label create` snippets remain useful when that step was skipped, for the upstream repo, and for the feedback labels, which are **not** auto-provisioned on
> consumer projects.

## Labels used by `sf feedback`

| Label            | Color     | Purpose                                                                                                |
| ---------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `module-request` | `#0e8a16` | A user-filed request for a new module or optional skill. Sortable by 👍 for `sf feedback vote --list`. |
| `cli-bug`        | `#b60205` | A bug in the `sf` CLI itself (commands, prompts, non-interactive flags, etc.).                         |
| `scaffold-bug`   | `#d93f0b` | A bug in generated project code (scaffolds/blueprints/overlays/modules).                               |

## Labels used by `sf-srs`

The SRS workflow relies on three labels applied by maintainers on backlog / ready tickets. `sf-srs` reads them to decide which drafter (or spawner) to engage :

| Label          | Color     | Applied when…                                                                                   | `sf-srs` reaction                                                                              |
| -------------- | --------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `srs:drafting` | `#8B5CF6` | A ticket needs its FR / Epic specification drafted or refined before the team can commit to it. | The skill enters drafting mode : browse → draft → write (see `sf-srs/SKILL.md`).               |
| `srs:update`   | `#F97316` | An existing SRS page must be updated to match code that has drifted from its documented spec.   | The skill audits the linked page, proposes a diff, and updates in place (owned by SUB-8).      |
| `srs:new`      | `#3B82F6` | A new Epic / FR page must be created from scratch (no existing notes, purely forward-looking).  | The skill runs the new-spec drafter (interactive — owned by SUB-8) and writes via `write-srs`. |

A ticket carries at most one SRS label at a time. `sf-srs` treats "no SRS label" as "this ticket does not need SRS involvement".

## One-time setup on a fresh fork or repo

Run once, from anywhere (requires `gh auth login`). The `|| true` keeps the script idempotent — existing labels return a non-zero exit code but we don't want the loop to abort.

```bash
# Feedback labels
gh label create module-request --repo DiamondForgeFr/SaasFoundryAI --color 0e8a16 --description "User-filed module request" || true
gh label create cli-bug        --repo DiamondForgeFr/SaasFoundryAI --color b60205 --description "Bug in the sf CLI"         || true
gh label create scaffold-bug   --repo DiamondForgeFr/SaasFoundryAI --color d93f0b --description "Bug in generated code"     || true

# SRS workflow labels
gh label create srs:drafting --repo DiamondForgeFr/SaasFoundryAI --color 8B5CF6 --description "sf-srs: ticket needs spec drafting / refinement" || true
gh label create srs:update   --repo DiamondForgeFr/SaasFoundryAI --color F97316 --description "sf-srs: existing SRS page must be updated"        || true
gh label create srs:new      --repo DiamondForgeFr/SaasFoundryAI --color 3B82F6 --description "sf-srs: create a new Epic / FR spec from scratch" || true
```

## How the CLI uses these labels

- **`sf feedback request`** creates issues with `module-request` and searches existing `module-request` issues to dedup.
- **`sf feedback bug --source cli`** creates with `cli-bug` ; `--source scaffold` uses `scaffold-bug`. Both search their own label for dedup.
- **`sf feedback list`** filters by all three feedback labels by default and shows them in a single table.
- **`sf feedback vote --list`** ranks open `module-request` issues by 👍 reaction count.
- **`sf-srs` skill** reads the `srs:*` label on an active ticket to pick the right drafter action (see `.claude/skills/sf-workflow/SKILL.md` — "SRS Handoff").

## Labels used by `sf-workflow` (Nature axis)

The Nature axis controls whether a ticket must visit **Human Testing** or can skip straight to **In Review** after AI Testing. See `.claude/skills/sf-workflow/SKILL.md` "Nature axis" section.

| Label                | Color     | Purpose                                                                                                      | Workflow effect                                               |
| -------------------- | --------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `nature:user-facing` | `#0E8A16` | Bug fix or feature with visible UX impact (default behaviour when no `nature:*` label).                      | Mandatory `AI Testing → Human Testing → In Review → Done`     |
| `nature:internal`    | `#C5DEF5` | Refactor, scaffolding, internal tooling, doc-only change — ships its own PR.                                 | Optional `AI Testing → In Review → Done` (skip Human Testing) |
| `nature:bundled-pr`  | `#FBCA04` | Child ticket under a delivery parent; one atomic commit lands on the parent's branch, with no individual PR. | `AI Testing → Done` (skip Human Testing **and** In Review)    |

Create them once with:

```bash
gh label create "nature:user-facing" --repo DiamondForgeFr/SaasFoundryAI --color "0E8A16" --description "Workflow: ticket has user-visible impact, requires Human Testing" || true
gh label create "nature:internal"    --repo DiamondForgeFr/SaasFoundryAI --color "C5DEF5" --description "Workflow: refactor/scaffolding/non-terminal story, Human Testing optional" || true
gh label create "nature:bundled-pr"  --repo DiamondForgeFr/SaasFoundryAI --color "FBCA04" --description "Workflow: bundled child commit on delivery parent branch, skips In Review" || true
```

The `workflow-cli.sh update-status` guard enforces the rule — see "Nature guard" in `.claude/skills/sf-workflow/workflow-cli.sh`.

## Label used by `sf-workflow` (UI mockup gate)

A ticket that changes the user interface carries the `ui` label. It is a workflow marker, **not** a nature label, and the session sets it (`create-ticket --ui`, `create-subtask --ui`,
`workflow-cli.sh set-ui <ticket>`). `update-status` refuses such a ticket on its way to the developer's review until the validation of its mockup is recorded (`record-ui-validation`). See
`.claude/skills/sf-workflow/SKILL.md` "UI mockup gate".

| Label | Color     | Purpose                                                                                       | Workflow effect                                                                                     |
| ----- | --------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ui`  | `#5319E7` | Ticket changes the user interface; a mockup the developer validated is required before review | `update-status` to In review (Solo), or to Human testing (Team), needs a recorded mockup validation |

`set-ui` creates the label when the repository lacks it, and so does `sf new`. Create it once by hand with:

```bash
gh label create "ui" --repo DiamondForgeFr/SaasFoundryAI --color "5319E7" --description "Workflow: ticket changes the user interface; a validated mockup is required before review" || true
```

## Label used by the SRS ticket gate (internal task)

On a project with an SRS backend, a task created with `create-ticket task … --internal` (or `create-subtask … --type task --internal`) carries the `internal` label. It is a marker, **not** a nature
label: any session sets it, it skips no testing step, and rule 8 lets the task through without an SRS page only when the project exempts `internal-task` (`sf srs ticket-gate`). A ticket that drafts
the SRS gets its `srs:new` or `srs:update` label the same way, from `--drafting <new|update>`.

| Label      | Color     | Purpose                                   | Workflow effect                                                      |
| ---------- | --------- | ----------------------------------------- | -------------------------------------------------------------------- |
| `internal` | `#C5DEF5` | Internal task with no user-visible change | None on the statuses; the task was created as the internal-task kind |

The board CLI creates the label, and the `srs:*` ones, when the repository lacks them. Create it once by hand with:

```bash
gh label create "internal" --color "C5DEF5" --description "Workflow: internal task, no user-visible change; not a nature label"
```

## Labels used by `sf-tool-github-projects` (complexity)

The complexity label sets the rigor applied in each phase (agents, tests, reviews). A ticket carries one at a time: `set-complexity` removes the old label first, and `sf new` creates all four.

| Label                 | Color     | Use case                                        |
| --------------------- | --------- | ----------------------------------------------- |
| `complexity: bug`     | `#FF5555` | Bug fix — direct fix + regression test          |
| `complexity: low`     | `#7CFC00` | Oneshot-style, minimal ceremony                 |
| `complexity: medium`  | `#FFD700` | Structured plan + validation                    |
| `complexity: complex` | `#FF1493` | Full adversarial review (security, logic, perf) |

Create them once by hand, one command per call. `gh` prints `already exists` and exits non-zero on a label that is there: that is harmless, leave the label as it is and go on with the next one.

```bash
gh label create "complexity: bug"     --color FF5555 --description "🐛 Bug fix"
gh label create "complexity: low"     --color 7CFC00 --description "🟢 Low complexity"
gh label create "complexity: medium"  --color FFD700 --description "🟡 Medium complexity"
gh label create "complexity: complex" --color FF1493 --description "🔴 Complex / critical"
```

## Not managed here

- Any custom label a maintainer adds manually — the CLI ignores unrecognized labels.
