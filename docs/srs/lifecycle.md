# SRS Lifecycle

The SRS module runs its own mini-lifecycle inside the existing workflow. Rather than reinvent a board, it carves out a corridor between **Ready** and **Done** for tickets that carry an `srs:*` label,
while non-SRS tickets keep following the seven standard statuses untouched.

This page explains what each phase is for, how to drive a ticket through it, and where the SRS lifecycle meets the code-path workflow.

## The two lanes

On an SRS-enabled project, tickets flow through one of two lanes depending on their label:

| Label                                       | Lane        | Status path                                                                     |
| ------------------------------------------- | ----------- | ------------------------------------------------------------------------------- |
| _(none)_ or non-`srs:*`                     | Code path   | `Backlog → Ready → In progress → AI testing → Human testing → In review → Done` |
| `srs:drafting` \| `srs:update` \| `srs:new` | SRS drafter | `Backlog → Ready → In progress → ai-draft → human-review → spawning → Done`     |

The SRS lane sits inside the board's `In progress` column — you don't see extra columns on the GitHub Projects board, but `workflow-cli.sh` knows which lane a ticket belongs to via its labels.

::: tip Which label do I pick?

`srs:new` for a brand-new Epic tree · `srs:drafting` for an Epic being drafted from existing notes · `srs:update` for a revision on an existing Epic. All three enter the same lane — the label is
descriptive, the lane is identical.

:::

## The six SRS phases

### 1. Backlog

Same as a code-path ticket. The owner:

- Describes the Epic / FR / update they want to land
- Attaches the `srs:*` label
- Sets complexity (see [Complexity System](/workflow/complexity-system))

Nothing SRS-specific happens yet.

### 2. Ready

Same as a code-path ticket. Specs are validated. Claude confirms it understands the scope, challenges gaps, waits for the owner's go.

### 3. In progress (brainstorm)

The ticket is picked up. Claude and the owner scope the drafting session — what pages to touch, whether to ingest existing notes, what the target Epic page tree should look like. No files are written
yet.

Exit : both agree the inputs are sharp enough to run the drafter.

### 4. ai-draft

The AI drafter runs against the configured backend.

```bash
.claude/skills/sf-workflow/workflow-cli.sh transition-drafting <ticket> ai-draft                 # prints the procedure, touches nothing
.claude/skills/sf-workflow/workflow-cli.sh transition-drafting <ticket> ai-draft --spec <file>   # writes the drafted spec
```

No CLI drafts a new feature from a ticket: the agent writes the `DraftCandidate[]`, checks it with `srs-cli.sh validate --spec <file>`, and the phase writes it. What the agent drafts from depends on
the source :

- **Ingestion path** (when `pendingIngestion` is set, or the owner pointed at existing notes) : Claude calls `srs-cli.sh browse` to pick pages worth ingesting, then
  `srs-cli.sh draft --from notion-pages --ids ...` to fetch them as `RawContent`. Claude reads the raw content and proposes a `DraftCandidate[]` list (one Epic + its FR children) in the conversation.
  On owner approval, `srs-cli.sh write --spec <tmp.json>` applies the draft to the backend.
- **Codebase path** (mature project, the source tree is the truth of record) : Claude runs `srs-cli.sh draft --from codebase` — five scanners emit `ScannerFinding[]` for endpoints, UI flows, Prisma
  entities, specs, and docs. Claude clusters findings by `area`, proposes one Epic at a time in conversation, and writes accepted clusters via `srs-cli.sh write`. See
  [Scanner findings reference](/srs/scanner-findings) for the full JSON shape.
- **Green-field path** (no source notes) : Claude drafts the `EpicSpec` + `FrSpec[]` directly from conversation, serialises to `DraftCandidate[]`, then runs `srs-cli.sh write`.

At the end of this phase, the backend has an Epic page + one FR child page per requirement. `tools.srs.pendingIngestion` is cleared if it was set.

Exit : `write` returned exit code 0, pages are visible on the backend.

### 5. human-review

```bash
.claude/skills/sf-workflow/workflow-cli.sh transition-drafting <ticket> human-review
```

The spec owner reviews the backend page tree :

- Main spec page — overview, scope, user personas, traceability table
- FR-001, FR-002, ... pages — each with UR / FR / DS / TC blocks

If edits are needed, the owner does them directly on the backend. The drafter is **not** re-run — small tightenings live in the page; if the whole Epic needs a redo, go back to ai-draft.

Exit : owner explicitly approves (comments "OK to spawn" or bumps the transition manually).

### 6. spawning

```bash
.claude/skills/sf-workflow/workflow-cli.sh transition-drafting <ticket> spawning \
  --epic <feature-url-or-id> [--version <title-url-or-id>] [--milestone <release>] \
  --reconciliation-plan <path> --dry-run
```

Before this command, inspect the board, the approved SRS version, and the relevant source, tests, and documentation. The version Epic `<feature> - <version>` owns the Stories: spawn creates it, or
adopts the one a previous run created; `--ticket <epic>` names an existing one. The drafting ticket is never the parent — the Epic's body says `Drafted in #<ticket>`. The reconciliation JSON must
exactly cover every FR, cite those three evidence sources, and classify each requirement as `delivered`, `partial`, `missing`, or `superseded`. If any source is unavailable, the coverage is
incomplete, or a ticket match is ambiguous, the command stops before mutation.

```bash
# after reviewing the dry-run, repeat the same command without --dry-run
.claude/skills/sf-workflow/workflow-cli.sh transition-drafting <ticket> spawning \
  --epic <feature-url-or-id> --version <title-url-or-id> --milestone v1.0.0 \
  --reconciliation-plan /tmp/reconcile.json
```

The spawner enumerates FR page children of the selected version, renders Story bodies from `renderStoryTicketBody`, and reconciles them with the board before calling the configured workflow tool.
Delivered and superseded FRs are skipped, an exact canonical FR ticket is reused, and only missing or partial work without a match is created.

Each spawned child :

- Lands in the version Epic's sub-issues list
- Has a body read from its FR page and rendered by `renderStoryTicketBody` : the description, the URs with their narratives, the acceptance criteria, the DS references and the constraints, with the FR
  page link
- Sits on the project board in **Backlog** — ready to flow through the normal code-path workflow from there. A reused ticket already on the board keeps its status; one there with no status (the
  board's auto-add puts items there empty) gets Backlog. The spawn summary states the status each ticket holds on the board, and names the tickets it had to set

If a create response is interrupted, rerun the same command and plan. The spawner inspects open and closed tickets, recovers a single exact canonical match, and attaches it only when it has no parent.
It refuses contradictory FR ids, multiple canonical matches, and implicit reparenting rather than claiming unconditional idempotency.

Exit : every FR page has a matching child issue in Backlog. Board moves the drafter ticket to **Done**.

### 7. Done

The drafter board item reaches Done and keeps its `srs:*` label as provenance. Its child Stories live on, each following the code-path lane independently.

## Commands — one-page reference

All commands are driven from two wrappers :

| Command                                                                  | What it does                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `workflow-cli.sh transition-drafting <ticket> <phase> [options]`         | Moves the drafter ticket through `ai-draft \| human-review \| spawning \| done` |
| `srs-cli.sh validate`                                                    | Smoke-test the configured backend (`adapter.init()`)                            |
| `srs-cli.sh browse --parent <id>`                                        | List direct children of a backend page                                          |
| `srs-cli.sh draft --from notion-pages --ids <ids>`                       | Fetch pages as `RawContent` for conversational drafting                         |
| `srs-cli.sh write --spec <path>`                                         | Apply `DraftCandidate[]` to the backend (creates Epic + FR pages)               |
| `transition-drafting <ticket> spawning --epic … --reconciliation-plan …` | Reconcile evidence, then reuse or create the required Story sub-issues          |
| `srs-cli.sh apply-update < patch.json`                                   | Conversational eval hook — add a UR / FR / DS / TC, or change an FR in place    |
| `srs-cli.sh eval [--review-packet <path>]`                               | Batch freshness score SRS vs. codebase (L1 script + L2 hints + L3 AI packet)    |

::: warning `update-status` is gated on SRS tickets

`workflow-cli.sh update-status <ticket> "AI testing|Human testing|In review"` is **rejected** when the ticket carries an `srs:*` label. SRS tickets have their own phases (`ai-draft`, `human-review`,
`spawning`) — always use `transition-drafting` instead. The guard fails open if label fetch errors so networked teams aren't punished by infrastructure hiccups.

:::

## Continuous evaluation (conversational)

Outside of the drafter lifecycle, `tools.srs.enabled = true` turns on a conversational hook : when a chat turn adds a **User Requirement**, **Functional Requirement**, **Design decision**, or **Test
Case** to a feature the SRS already holds, or changes an existing **Functional Requirement**, Claude **interjects**, proposes a diff, and — on accept — applies it through `srs-cli.sh apply-update`.

An idea that no ticket or SRS page holds yet gets no diff: it [opens a spike first](/workflow/github-integration#an-idea-opens-a-spike-first).

Detection heuristics (summarised here ; canonical list lives in
[`sf-srs/SKILL.md § Conversational eval hook`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/skills/sf-srs/SKILL.md)) :

| Signal                               | Target                             | Example                                                         |
| ------------------------------------ | ---------------------------------- | --------------------------------------------------------------- |
| Describes a user need / outcome      | new **UR** on the Epic page        | "users should be able to log in with SSO"                       |
| Defines a new feature / rule         | new **FR** page under the Epic     | "we need a feature that lets admins export audit logs as CSV"   |
| Clarifies an implementation decision | new **DS** on the relevant FR page | "let's use BCrypt with cost factor 12 for password hashing"     |
| Adds an acceptance / test condition  | new **TC** on the relevant FR page | "and a test that proves unicode passwords are accepted"         |
| Reopens a previously closed decision | the FR is changed in place         | "on reconsidère la règle : finalement on autorise les chiffres" |

Trivial turns (`ok`, `thanks`, pure tool results, formatting tweaks) are skipped. The confirmation flow is :

```
💡 Ce que tu viens de décrire ressemble à <UR / FR / DS / TC>. Proposition :
  • <target page> — add <item id> : <narrative | title>
  • (if TC) steps : ...

J'applique via `srs-cli.sh apply-update` ? [accept / edit / reject]
```

- **accept** → Claude builds the patch JSON, calls `srs-cli.sh apply-update`, continues the coding task
- **edit** → rework the wording with the owner, then re-confirm
- **reject** → drop the proposal ; Claude does not re-propose the same item in the same conversation

### Changing an existing FR

A revision of an FR is not appended as a design item: it is applied to the FR where it is listed, with an `update-fr` patch that names the FR id and the fields that change (`title`, `description`,
`priority`, `complexity`, `endpoint`, `requestBody`, `securityRationale`, `acceptanceCriteria`, `validationRules`, and the references `urRefs`, `dsRefs`, `tcRefs`). The FR page (its Summary and
Field/Value tables, its heading and page title for a new title), the FR table of its version and the FR table of its feature show the new values, and one line is added to the version's "What changed
in this version". A change of references also reaches the feature's UR, DS and TC tables: the Related FR cell of each row an id names follows. The adapter contract has an in-place update
(`SrsAdapter.updateSections`) for this, implemented for Notion; a backend without it is refused with exit 5 and nothing is written.

- **Preview first** — `srs-cli.sh apply-update --dry-run < patch.json` prints the old → new value of every cell and the change line, and writes nothing. Claude shows it before it asks to apply.
- **Refused before any write** — an unknown or duplicated FR id, an FR page that cannot take the change, an empty patch, an unknown field, and a reference to an id that no row of the feature's UR, DS
  or TC table lists.
- **References** — `urRefs`, `dsRefs` and `tcRefs` take the whole list (which sets every row of that table) or `{ "add": […], "remove": […] }` (which touches only the rows named). A reference the FR
  page carries that no row lists is kept, and the result's `notPlaced` says so.
- **Safe to repeat** — a cell already at its value is left alone and the change line is not written twice. A write that stops midway exits 6 with `applied`, `pending` and `before`; applying the same
  patch again finishes it.
- **The Story is re-synced separately** — a Story already spawned from the FR keeps the old text until `sf srs resync-story --fr <id>` brings it back in line; the result's `followUps` names the Story
  and the command. In Backlog it is rewritten where the SRS wrote it and no one has since, and what the developer wrote is held and quoted in a comment; from the next status on, a comment only. Run it
  with `--dry-run` first. See [`sf srs`](/cli/sf-srs#re-syncing-a-story-after-its-fr-is-amended).
- **A criterion by id** — `acceptanceCriteria` accepts `{ "replace": [{ "id": "AC-2", "text": "…" }] }`: the criterion is rewritten where it stands, and `AC-<n>` is its own label, else its position.

### Amending under an `srs:update` ticket

An `srs:update` ticket changes pages that exist, so it drafts no spec and takes no reconciliation plan. Its `update-fr` and `update-epic` patches carry `"ticket": "<n>"`: each FR page gains
`Changed for #<n> — <change> [acceptance criteria: AC-2 replaced]` in its Changes section, and the version's line ends `(#<n>)`. `update-epic` rewords the Scope or the Business Value of a feature or a
version in the same way. Spawning then files **one** Story, `SRS amendment #<n> — FR-A, FR-B`, from those lines:

```bash
workflow-cli.sh transition-drafting <n> spawning --epic <feature> [--version <version>] [--fr <FR-A,FR-B>] --dry-run
```

The Story goes under the Epic of the version that records the change. A Done Epic, the version's or the one `--ticket` names, is never reopened (exit 10: pass `--ticket <open epic>`, or record the
change on a later version); a re-run reuses the Story, and an `--fr` that names an FR with no `Changed for #<n>` line exits 2. The Story is found again by the marker its body opens with, and only when
a maintainer wrote it or the board or an Epic holds it: the repository may be public, so any other ticket carrying the marker is ignored. A Scope or Business Value reworded on its own (`update-epic`)
leaves no FR to deliver and spawns no Story. Applying a patch of the same ticket again completes the FR's `Changed for #<n>` line and never repeats it; a criterion replaced by its position is refused
when the same patch removes an entry before it, since the position changes with the patch.

### Scope limits (intentional)

- **A UR / DS / TC / NFR can only be added** — changing one in place is out of scope. A revision of one is proposed as an appended item that documents the reversal.
- **Where an addition lands** — `add-ur` / `add-ds` / `add-tc` / `add-nfr` go to their table on the feature page, with the version of the page they were added from. Only when the page is not part of
  the SRS, or the table is missing, do they fall back to an "Added …" heading2 at the end of the target page, and the result says so.
- **`add-fr`** creates a brand-new FR child page under the version, then adds its row to the version's FR table and change list and to the feature's tables.
- **Throttling** — one proposal maximum per conversation turn. No persistent dedup cache — the turn boundary is sufficient.

## How the SRS lane meets the code-path lane

The seam is the **spawn** : at that moment, the drafter ticket hands off to N GitHub Stories, each of which now lives in its own code-path flow.

```
   SRS lane (drafter ticket, srs:* label)        Code-path lane (spawned Stories, srs:new label)

   Backlog → Ready → In progress                 [produced by spawn]
                    → ai-draft
                    → human-review
                    → spawning ──────────────▶   Backlog → Ready → ... → Done
                                             ▶   Backlog → Ready → ... → Done
                                             ▶   Backlog → Ready → ... → Done
                    → Done
```

- Drafter ticket : **one** lifecycle pass, closed when the pages land and the Stories are created
- Spawned Stories : **one normal code-path flow each**, independently claimed, implemented, tested, merged

If an FR evolves after spawning (a TC is added via the conversational eval hook, or a manual edit on the FR page), the Story ticket body isn't automatically re-rendered — the link back to the FR page
is the source of truth. When the Story is picked up, the implementer reads the current FR page.

## Next steps

- [SRS module overview](/modules/srs) — what ships, how to enable
- [SRS walkthrough](/srs/walkthrough) — a complete end-to-end tutorial
- [Updating projects → Enable SRS on an existing project](/guide/updating-projects#enable-srs-on-an-existing-project)
- The canonical skill contract : [`.claude/skills/sf-srs/SKILL.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/skills/sf-srs/SKILL.md)
