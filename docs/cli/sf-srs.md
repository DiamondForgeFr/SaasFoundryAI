# sf srs

Operations on the SRS workspace — the specification tree the AI drafts from and spawns tickets against.

This is the **non-AI path**: everything below can equally be asked of the agent in conversation, which drives these same commands through the `sf-srs` skill. The commands exist so the operations are
scriptable, testable, and inspectable without a model in the loop.

## Usage

```bash
sf srs <action> [args...]
```

Requires the [SRS module](/modules/srs) to be installed and a backend configured in `.saasfoundry.json` under `tools.srs`.

## Actions

| Action         | What it does                                                               |
| -------------- | -------------------------------------------------------------------------- |
| `help`         | Print the usage message                                                    |
| `validate`     | Smoke-test the configured backend, or check a spec offline with `--spec`   |
| `browse`       | List the direct children of a parent page, as JSON                         |
| `draft`        | Produce draft material — from backend pages, or by scanning the codebase   |
| `write`        | Apply a `DraftCandidate[]` spec file through the adapter                   |
| `versions`     | List the versions the SRS declares — what a release scope is proposed from |
| `next-ids`     | The next version number and free requirement ids of a feature              |
| `spawn`        | Turn an Epic page into tickets                                             |
| `normalize`    | Enumerate an Epic's FR pages and create Story sub-tickets                  |
| `apply-update` | Add a requirement, or change an FR, a feature or a version in place        |
| `resync-story` | Bring the Story spawned from an FR back in line with its amended FR page   |
| `eval`         | Score SRS freshness against the codebase                                   |
| `ticket-gate`  | Read or record which tickets the board CLI creates without an SRS page     |

### Details

```bash
sf srs validate [manifest]
sf srs validate --spec <path>
sf srs browse --parent <id> [--manifest <path>]

sf srs draft --from notion-pages --ids <id1,id2,...> [--manifest <path>]
sf srs draft --from codebase [--path <dir>] [--manifest <path>]

sf srs write --spec <path> [--manifest <path>] [--no-clear-pending]
sf srs versions [--root-page <id>] [--manifest <path>]
sf srs next-ids --feature <page-url-or-id> [--json] [--manifest <path>]

sf srs spawn --epic <page-url-or-id> [--ticket <n>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--dry-run] [--manifest <path>] [--bypass-reason <text>]
sf srs spawn --epic <page-url-or-id> --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--ticket <open epic>] [--dry-run] [--manifest <path>]

sf srs normalize [--feature <url-or-id>] [--version-name <name>] [--apply]
                 [--manifest <path>] [--root-page <id>]

sf srs apply-update [--patch <path>] [--dry-run] [--manifest <path>]
sf srs resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest <path>]
sf srs eval [--path <dir>] [--root-page <id>] [--threshold <pct>] [--json] [--manifest <path>]

sf srs ticket-gate [status] [--json]
sf srs ticket-gate exempt <bug|internal-task|task...|none> [--json]
```

`ticket-gate` reads or records the kinds of ticket that `create-ticket`, `create-subtask` and `create-epic` create without an SRS page (rule 8), in `tools.srs.ticketGate.exempt`. Absent, it exempts a
`bug` (type `issue`, or `--complexity bug`) and an `internal-task` (`task --internal`, or the developer's `--nature internal`); `task` exempts every task, `none` exempts nothing, and a story or an
epic is never exempt. Choosing the kinds is the developer's decision. A ticket that drafts the SRS (`task --drafting <new|update>`) is no kind of this list: it passes whatever the list says, and its
`srs:*` label puts it under the drafting guards. It exits 3 on a project without an SRS backend.

`write` re-reads a feature it adds a version to, right before the first page, and refuses the batch (exit 2, nothing written) when that feature already holds the version title or number, or any
UR/FR/DS/TC/NFR id the batch declares — two sessions extending one feature used to write the same `v3` and the same ids. `next-ids` gives the numbers to use instead, read from the SRS itself rather
than from an earlier reading.

Both read every page of the feature: the feature page, its version pages, the FR pages and the pages below them, with what toggles, callouts, columns and sub-lists hold. An id counts wherever it is
written: a table cell (a Related UR/DS/TC cell included), a heading, a paragraph, a list item or a page title. A sub-numbered id such as `TC-LOAN-001-1` also holds `TC-LOAN-001`. `next-ids` proposes
numbers only in the areas the feature numbers its own requirements in, so an id cited from another feature gets no next id.

`write` also refuses an id the feature only mentions, with no table row or page of its own, and names the page it was found on: its row may be missing from the tables, or it belongs to another
feature. An FR may cite such an id; it may not declare it. When the id is meant for the content you are writing, leave it out of the batch and add it with `apply-update`. The one exception is an FR
that its version lists while no page carries it, as a batch that stopped halfway leaves it: attached to that version, it is written.

Three places are not read: the rows of a Notion database, page comments, and the ids a range leaves out (`TC-LOAN-001…025` counts as `TC-LOAN-001` only). Reading takes one request per page, one per
table and one per block that holds others, three pages at a time, so it can take a minute on a feature of several dozen FR pages. A page that cannot be read stops the command.

`apply-update` adds a UR, FR, DS, TC or NFR (`add-ur`, `add-fr`, `add-ds`, `add-tc`, `add-nfr`) where `write` would have put it: in its table on the feature page, with the version of the target page,
and an FR also in its version's FR table and change list. It appends under an "Added …" heading only when the page is not part of the SRS or the table is missing, and says so.

### Changing an existing FR

`apply-update` also changes an FR that already exists, in place, with an `update-fr` patch. The patch names the FR by its id and the fields that change:

```json
{
  "kind": "update-fr",
  "frId": "FR-AEX-014",
  "changes": {
    "description": "Routes by the cost of delivering a ticket, duration included.",
    "acceptanceCriteria": { "add": ["Durations break ties between tiers"], "remove": ["Exact text of a criterion to drop"] }
  },
  "change": "Amends FR-AEX-014 — cost per delivered ticket"
}
```

`changes` may carry `title`, `description`, `priority` (`P1`, `P2` or `P3`), `complexity`, `endpoint`, `requestBody`, `securityRationale`, `acceptanceCriteria`, `validationRules` and the references
`urRefs`, `dsRefs` and `tcRefs`. A list takes the whole array, which replaces it and keeps its order, or `{ "add": […], "remove": […] }`, which edits it: `remove` matches the exact text of an entry,
an entry already in the list is not added again, and one that is not in the list only produces a warning.

A criterion is also addressed by its id, `AC-<n>`: the label it opens with, else its position in the list. `{ "replace": [{ "id": "AC-2", "text": "…" }] }` rewrites it where it stands, so it keeps its
place, `{ "remove": [{ "id": "AC-3" }] }` drops a labelled one, and `add` appends. An id the list does not hold is refused.

The references hold the ids of the FR's user requirements (`UR-…`), design specifications (`DS-…`) and test cases (`TC-…`). They take the same two shapes: the whole array, which sets the list (`[]`
empties it), or `{ "add": […], "remove": […] }`. The ids are trimmed and upper-cased, an id of another category (a `DS-…` in `urRefs`) is refused, and there is no `replace`: an id is not reworded.

```json
{ "kind": "update-fr", "frId": "FR-AEX-014", "changes": { "urRefs": { "add": ["UR-AEX-3"], "remove": ["UR-AEX-2"] } } }
```

The FR changes where it is listed, and nothing is appended as a separate item:

- the FR page: its Summary table and its Field/Value table, and for a new title its heading and its page title;
- the FR table of the version that holds the FR, and the FR table of its feature (they show the title and the priority; the feature's table also shows the Related UR and Related DS cells, but has no
  Related TC column);
- for the references, the Related FR cell of the UR, DS and TC rows on the feature page, which name the FRs that point to them: the FR joins the rows an `add` names or a whole list contains, and
  leaves the rows a `remove` names. A whole list also takes the FR out of every other row of that table, whoever wrote the link, so that its links read the same on both sides; `add` and `remove` touch
  no other row. A Related FR cell is rewritten as plain text: a mention or a link put in it by hand is lost, which `--dry-run` shows;
- one line in the "What changed in this version" list of the version that holds the FR: the patch's `change`, or `Amends <id> — <title> (<fields>)`. `versionPageId` records it on another version of
  the same feature instead, for an FR of an earlier version that is amended during later work.

For an `srs:update` ticket, add `"ticket": "<n>"`. The FR page then gains `Changed for #<n> — <change> [acceptance criteria: AC-2 replaced, AC-5 added]` in its Changes section (made at the end of the
page when it is missing), and the version's line ends `(#<n>)`. `changes` may be `{}` with a `change`, to record an amendment that was already applied. `spawn --amendment` reads these lines. A project
whose tickets have [keys](/cli/sf-workflow#ticket-keys) gets the key wherever this page writes `#<n>`: `Changed for PROJ-12 — …`, `(PROJ-12)`.

`--dry-run` prints the old and new value of every cell, the change line and any warning, and writes nothing. Applying the patch for real prints the same document with `"dryRun": false`:

```json
{
  "kind": "update-fr",
  "frId": "FR-AEX-014",
  "dryRun": true,
  "changes": [{ "page": "fr", "where": "FR page › Description", "before": "…", "after": "Routes by the cost of delivering a ticket, duration included." }],
  "changeLine": { "status": "would-add", "text": "Amends FR-AEX-014 — cost per delivered ticket", "versionTitle": "v1 — Routing" },
  "before": { "description": "…" },
  "followUps": [
    "Story #1017 (open) was spawned from FR-AEX-014 and keeps the old text: run `sf srs resync-story --fr FR-AEX-014 --dry-run` to see what it would change, then without --dry-run to bring it back in line."
  ]
}
```

What it refuses, with exit `2` and nothing written: an FR id that no page carries or that several carry (`pageId` names the one to change), a `pageId` or `versionPageId` that does not fit, an FR page
that cannot take the change (a page written before the Complexity row existed, or edited by hand), an empty patch, an unknown field, a value outside `P1`–`P3` or the complexity levels, `id` and
`group`, and a reference to an id that no row of the feature's UR, DS or TC table lists (an id of another feature is refused too, since only the FR's own feature page is read). An id the FR page
already lists but no row does (written before, or by hand) is kept instead, and the result's `notPlaced` says that its Related FR cell is not updated; an id taken out need not be a row. A backend
whose adapter cannot change a page that already exists exits `5` and writes nothing; Notion can. `--dry-run` belongs to `update-fr` and `update-epic`: an `add-*` patch with `--dry-run` exits `2`
rather than writing.

It is safe to repeat. A cell already at its value is left alone and the change line is not written twice, so applying the same patch again makes no write. The FR page is written first, then the
version table, the feature table, the UR, DS and TC rows and the change line, so the history never claims a change the tables lack. A write that stops midway exits `6` and prints `applied`, `pending`
and `before`; applying the same patch again finishes it, and a patch whose `changes` is that `before` goes back (the references return as whole lists). The Related FR cells are asserted from the
patch, never compared with the FR page, so a write that stopped after the FR page was written still leaves the rows to finish.

The Story already spawned from the FR keeps the text the FR had until it is re-synced: `apply-update` never writes to a ticket, since the developer may have written in it. The result's `followUps`
names the Story and the command that brings it back in line, [`resync-story`](#re-syncing-a-story-after-its-fr-is-amended); for an `srs:update` ticket `spawn --amendment` files the Story that says
what changed. A change of `tcRefs` alone leaves `followUps` out: the Story shows the user requirements and the design references, not the test cases.

### Changing a feature or a version

The Scope and the Business Value of a feature or a version are reworded with an `update-epic` patch:

```json
{
  "kind": "update-epic",
  "pageId": "<feature or version page id>",
  "changes": { "scope": "…", "businessValue": "…" },
  "change": "Scope now covers duration-based routing",
  "ticket": "<n>"
}
```

The text is changed where it stands, and one line records it: in the version's "What changed in this version", or in the feature's Changes section. `ticket` is optional and does what it does for an
FR. `--dry-run` previews the old and new text and writes nothing. The patch is refused, with exit `2` and nothing written, for an FR page, a page outside the SRS and a page with no such section.

### Re-syncing a Story after its FR is amended

```bash
sf srs resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest <path>]
```

A Story keeps the text its FR had when `spawn` filed it. `resync-story` reads the FR page as it reads now (with the user requirement narratives and design titles of its feature page) and the Story as
it stands, and brings the Story back in line without taking from the developer what the developer wrote. It serves a page amended with `apply-update` and one amended by hand alike. `--dry-run` reads
everything and writes nothing; apply it once the plan reads right. `--page` names the FR's page when several carry its id.

**What it changes.** The title and the sections that derive from the FR: Objective, Context (User Requirements), Scope (Functional Requirements), Acceptance Criteria, Specifications, Constraints and
Design References. Dependencies, text before the first heading and any section the template does not write are never touched, and a section the Story lacks is not added. The priority is on no Story,
so a change of priority changes nothing.

**What tells the SRS's text from the developer's.** `spawn` ends every Story body with a marker, `<!-- sf-srs-story: FR-AEX-014 … -->`, holding a hash of what the SRS proposed for each of those parts.
A part that still hashes to its entry is rewritten. A part that does not has been written in: it is **held**, left as it is, and the comment quotes it beside what the FR page says, for you to merge by
hand. A held part stays held, and says nothing again, until the developer aligns it. A Story spawned before the marker has none: a section is rewritten when it reads as the template writes it, the
Objective and the Constraints (free text, which an edit cannot be told from) are always rewritten with the old text quoted, and a section that holds anything else is held. The rewrite adds the marker.

**What the status decides.** Only the first status of `workflow.statuses` (Backlog under the Solo preset) is read as "nothing has started":

| The Story is…                                                                           | `resync-story`…                                                                                                                  |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| in the first status, or not on the board                                                | rewrites the parts the SRS wrote, holds the others, and updates the complexity label (see below)                                 |
| open in any other status (In progress, AI testing, … a name the workflow does not list) | writes nothing to it and posts a comment saying what the FR page says now                                                        |
| closed                                                                                  | names it in the output and leaves it. An amendment of delivered work goes through an `srs:update` ticket and `spawn --amendment` |

With no `workflow.statuses` in the manifest there is no first status to name: only a Story that is not on the board is rewritten, the others are commented, and the run warns.

**The record.** Every change is recorded as a comment on the ticket **before** the body is written, with the text before and after. The comment opens with `<!-- sf-srs-story-sync: … -->`, one token
per change; the latest comment of a maintainer (`OWNER`, `MEMBER` or `COLLABORATOR`: the repository may be public) that holds every token of a run is what makes a second run post nothing. The ticket
is read again just before it is written and refused if it changed meanwhile.

**The complexity label** is replaced only in the first status, and only while it is still what the SRS last proposed: a label the developer retagged is kept. It is set when the Story has none. A Story
with no marker has no record of what was proposed, so its label is replaced and the comment says so. Past the first status the comment names the new level and the `workflow-cli.sh retag` call.

**Which Story.** The board is searched for the ticket that carries the FR's page, as `spawn` does. Two open ones exit `2`: `--ticket <n>` names the one to re-sync, skips the search (which can lag a
few minutes behind a new ticket), and is refused when that ticket does not link the FR's page or is the Story of an amendment. A ticket closed as not planned is ignored.

Every ticket read and write goes through `workflow-cli.sh` (`get-ticket <n> --json`, `edit-ticket <n> [--title <title>] [--body-file -]`, `comment <n> -` and `retag <n> <level>`), with the texts on
stdin. When the adapter does not declare a command the run needs, the run exits `2` before its first write and names it. Exit `5` covers a board or an SRS that cannot be read; exit `6` is a write that
stopped, with `applied` and `pending` in the output, and running the command again finishes it without posting the comment twice.

**On Jira**, the same command works, with these differences:

- A Story that nobody touched has nothing to change, although Jira gives its text back written another way (`- item` for `* item`): both texts are compared as Jira gives them back.
- A Story whose description holds what Markdown cannot say (an image, a mention, a panel…), marks of Markdown somebody typed in Jira, or two lists that follow each other, is not rewritten, since that
  would destroy it. Nor is one where the rewrite would take away a look somebody gave the text (italics, a colour, a centred paragraph). It gets the comment, with this reason, whatever its status.
- Jira is asked whether it takes the new text before the comment is posted. A text that is too long, or that opens a block of code it never closes, exits `2`, with nothing written. A Story past the
  first status needs only the comment, and gets it.
- Words typed below the last line of a Story, the sync marker, or on that line, are kept. A rewrite puts them at the end of the section above, and every later re-sync then leaves that section as it
  is.
- The text is written only while the ticket is as the run read it. Jira has no lock, so one case stays: see [editing a ticket](/skills/tool-skills#editing-a-ticket).
- Jira does not say who maintains a project, so a sync comment counts as the record when a person with an Atlassian account wrote it. The comments of an app account do not count: do not use its token.

```json
{
  "kind": "resync-story",
  "frId": "FR-AEX-014",
  "frPage": "https://www.notion.so/…",
  "dryRun": true,
  "stories": [
    {
      "number": "1017",
      "state": "OPEN",
      "boardStatus": "Backlog",
      "mode": "rewrite",
      "modeReason": "in the \"Backlog\" status, the first of the workflow",
      "sections": [
        { "field": "objective", "heading": "Objective", "outcome": "would-rewrite" },
        { "field": "criteria", "heading": "Acceptance Criteria", "outcome": "held", "reason": "edited since the last sync" },
        { "field": "specs", "heading": "Specifications", "outcome": "unchanged" }
      ],
      "complexity": { "label": "complex", "proposed": "low", "action": "replace" },
      "body": { "status": "would-write" },
      "comment": { "status": "would-post" }
    }
  ]
}
```

### Spawning tickets

`--milestone` on `spawn` **declares the release these tickets ship in**: the milestone is created or reused, the version page is linked to it, and the Stories of the run, created or reused, join it.
An Epic the run creates joins it too. An Epic that already exists, given with `--ticket` or found from an earlier run, keeps its milestone: an Epic may span several releases, and only its Stories
carry one. The dry run says so, and since 1.3.0 `spawn` no longer moves the Epic ([#1119](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1119)).

`--complexity <level>` on `spawn` labels every created Story whose FR page states no complexity (`bug`, `low`, `medium` or `complex`); an FR page's own Complexity wins. The summary lists any Story
left without one, which the workflow refuses to move out of Backlog.

`--version` accepts the version's title, its page id with or without dashes, or its URL from either `www.notion.so` or `app.notion.com`.

Before creating anything, `spawn` searches the repository for tickets that already carry each FR, three FRs per GitHub search. GitHub allows 30 searches a minute; when a search hits that limit,
`spawn` waits 60 seconds and retries, up to three times. Set `SF_SEARCH_RATE_LIMIT_WAIT` (seconds) to change the wait. On Jira, whose search is late for a new ticket, see
[Stories from the SRS](/skills/tool-skills#stories-from-the-srs).

One `spawn` at a time writes in a clone, its worktrees included: a second one stops with exit `10`, creates nothing and names the lock, `saasfoundry/srs-spawn.lock` in the Git folder. The lock of a
run that was killed is taken over; if the message still comes back when no spawn runs, remove the files it names. A dry run takes no lock, and a lock says nothing of another clone: do not spawn one
version from two clones at once.

`spawn` reuses the ticket that already carries an FR's canonical page, with or without `--reconciliation-plan`. A closed ticket is reused as it is and never reopened, a ticket closed as not planned
(how a duplicate is closed) is ignored, and an FR with no ticket is created. Two candidates for one FR, a ticket whose title names the FR id but links another page, or a candidate that belongs to
another parent, stop the run with exit `10` before anything is written. An FR id that a Story only cites in its body, such as a related FR of the same version, makes it no candidate. Without
`--ticket`, the open version Epic that a previous run created is adopted instead of created again: `spawn` recognises it by the version page link it wrote in the Epic body, then by its
`<feature> - <version>` title, so a version page renamed between two runs keeps its Epic. When the Stories hang under an Epic `spawn` cannot recognise, such as one made by hand, the run stops and
names that Epic: pass `--ticket <n>` if it is the version's Epic.

#### Re-running spawn after adding an FR

Adding an FR to a version that was already spawned needs no reconciliation plan: run the same `spawn` again. The Stories that already exist are reported and left alone, and only the new FR's Story is
created, under the same Epic. A third run creates nothing.

`--dry-run` shows it before anything is written. The first line counts the FRs, `5 FR page(s): 1 new, 3 already ticketed`, the `•` list names only the Stories the run creates, and each FR gets one
line: `exists #N, skipped`, `exists #N (closed), skipped`, `new`, or `blocked — <reason>` (a blocked FR makes the dry run exit `10` too). `exists #N, skipped (linked under the delivery parent)` marks
a Story with no parent, which joins the Epic instead of being created again. A duplicate that already exists is detached from its Epic with `workflow-cli.sh unlink-subtask <epic> <duplicate>`; close
it as not planned and every later `spawn` ignores it.

#### Spawning the amendment of an `srs:update` ticket

An `srs:update` ticket amends FRs that already have a Story, so it takes no reconciliation plan and files no Story per FR. `--amendment` files the one Story of the ticket:

```bash
sf srs spawn --epic <feature> --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--ticket <open epic>] [--dry-run]
```

`workflow-cli.sh transition-drafting <n> spawning --epic <feature> …` dispatches to it for an `srs:update` ticket. The Story is titled `SRS amendment #<n> — FR-A, FR-B (+k)` and is built from the
`Changed for #<n>` lines of the FR pages; its first line is `<!-- sf-srs-amendment: #<n> -->`. For each FR it says what changed and what the page reads now: the amended criteria in a table, the
removed ones quoted. `--fr` narrows the Story to the FRs it names.

- **Parent:** the Epic of the version that records the change: `--version`, else the version whose "What changed in this version" has a line ending `(#<n>)`, else the version of the amended FRs (when
  they belong to several, exit `2`: pass `--version`). A Done Epic, the version's or the one `--ticket` names, is never reopened: the run exits `10`, and `--ticket <open epic>`, or recording the
  change on a later version, is the way out. With no Epic yet it exits `10` too: spawn the version first.
- **Re-run:** the Story whose body opens with the marker is reused (two of them: exit `10`), and an FR amended after it was spawned is named in the output, for you to add by hand (`resync-story`
  re-syncs the Story spawned from an FR, not this one). An `--fr` naming an FR with no `Changed for #<n>` line exits `2`. The marker is plain text and the repository may be public: a ticket that
  carries it is the Story only when a maintainer wrote it or the project board or an Epic of the version holds it. Any other is named in the output and ignored.
- **Reads:** the version pages come first; their `(#<n>)` lines name the FRs, and only those FR pages are read. When no version lists the ticket, or a line names no FR, every FR page is read.
- **Options:** `--reconciliation-plan` and `--bypass-reason` are refused (the Story is always created as `spawned-from-srs`). `--milestone` adds the Story alone to the release; the Epic keeps its own.
  `--complexity` defaults to the highest among the FRs.
- **Scope only:** an `update-epic` that rewords a Scope or a Business Value leaves no FR to deliver, so it spawns no Story: the ticket that asks for it is delivered by hand.

## Common options

| Flag                | Description           | Default             |
| ------------------- | --------------------- | ------------------- |
| `--manifest <path>` | Manifest file to read | `.saasfoundry.json` |

## Exit codes

A shared contract across every action, so a script can branch on the reason rather than on a message:

| Code | Meaning                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | success                                                                                                                                               |
| `2`  | bad input                                                                                                                                             |
| `3`  | missing backend                                                                                                                                       |
| `4`  | unknown backend                                                                                                                                       |
| `5`  | runtime failure, or a backend that cannot amend a page                                                                                                |
| `6`  | write partial — the output carries a `rollbackHint`, or for `update-fr` `applied`, `pending` and `before`; for `resync-story` `applied` and `pending` |
| `7`  | write succeeded, but clearing `pendingIngestion` failed                                                                                               |

An option an action does not know is bad input: the action exits `2` before reading or writing anything. `write` has no dry run — `sf srs validate --spec <path>` runs, without a backend, the checks
`write` makes before creating any page.

## Examples

```bash
# Is the configured backend actually reachable?
sf srs validate
```

```bash
# What would spawning this Epic create, without creating anything
sf srs spawn --epic https://notion.so/... --dry-run
```

```bash
# What re-syncing the Story of an amended FR would change, without changing it
sf srs resync-story --fr FR-AEX-014 --dry-run
```

```bash
# How stale is the specification against the code, as JSON
sf srs eval --json --threshold 70
```

## See also

- [SRS module](/modules/srs) — what it installs and which backends exist
- [SRS lifecycle](/srs/lifecycle) — how a page becomes a ticket
- [`sf status`](/cli/sf-status) — whether the SRS module is configured at all
