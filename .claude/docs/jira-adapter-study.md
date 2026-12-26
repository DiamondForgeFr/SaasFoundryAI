# Jira board adapter study (#1402)

Contract inventory, GitHub Projects to Jira Cloud mapping, decisions D1 to D6, the plan of the sandbox proof and its results.

Part of #431. Sections 1 to 6 were written before any Jira site was called: every Jira statement there comes from Atlassian's public documentation or from the public REST v3 OpenAPI document
(`developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json`), and each statement the documentation left open is marked **[proof]**. Phase 2 ran the plan of section 6 on a throwaway Jira Cloud
site of the developer on 2026-12-10: section 8 gives every result and settles each **[proof]** marker. Where section 8 contradicts an earlier section, section 8 is right.

Paths are relative to the repository root. Line numbers are those of `develop` at the time of writing (head `63ef1df5`).

## Developer decisions (2026-12-10)

The developer accepted the recommended option of every decision (section 4):

- **D1** Guards stay in the SaaSFoundry CLI; Jira only stores the state. Open workflow transitions, plus a drift check.
- **D2** A declared mapping in the manifest, checked by a `verify` command; nothing is created in a team's Jira.
- **D3** In a project SaaSFoundry creates (team-managed, Kanban): the five statuses and an open workflow, Jira's own Epic, Story, Task, Bug and Subtask mapped to the `sf-*` types. One Jira project is
  one SaaSFoundry board.
- **D4** `sf-epic` is a logical type mapped to whatever type sits at Jira's Epic level.

`sf-spike` was added after these decisions (#1528), and the adapter owes it what it owes the four other types. It is a logical type at level 0: map it to the project's native Spike type when its issue
type scheme has one, else to a type the adapter creates or the manifest declares (D2: nothing is created in a team's Jira). `get-issue-type` returns `sf-spike` for such an issue, since the status
guards of `workflow-cli.sh` read the type through it, and `create-ticket spike` creates nothing when the type cannot be given.

A spike also holds a brainstorm record (#1529), a series of comments that `workflow-cli.sh spike` writes with `comment` and reads with `get-ticket --json`. The adapter must return every comment,
oldest first and all pages included, as `comments: [{ body, authorAssociation }]`, and exit non-zero when it cannot. `body` must give back the Markdown that `comment` was given: the `##`, `###` and
`####` headings, the blank lines, the code blocks. The record holds no HTML marker, which ADF would not keep. `authorAssociation` is always given: `MEMBER` when everybody who can comment is trusted,
`NONE` for an author whose comments must not count. A revision without it is refused by name. `comment` exits 2 for a text longer than Jira takes, before it sends anything.

The decision on a spike (#1530) asks three more things of the adapter:

- `close-ticket <K> --reason <completed|not-planned>`: move the issue to its done status with the resolution of that name (`Done`, `Won't Do`, or the ones the manifest declares) and read both back. It
  answers yes for an issue already closed with that resolution, and fails for one closed with another. `get-ticket --json` then gives `state: CLOSED` and `stateReason: completed` or `not_planned`. A
  company-managed workflow keeps the resolution when an issue is reopened unless a post function clears it: the move out of done must clear it, or a dropped spike that is decided again stays not
  planned.
- `update-status <K> Done` right after it leaves the resolution as it is, and `update-status <K> Backlog` opens the issue.
- `find-tickets --contains <line> --state all --since <time>`: the ticket a `go` created is found by a whole line of its description. JQL `text ~` matches words and not lines, and its index lags a
  creation, so the adapter reads the issues created since that time and compares their text itself; it says `complete: false` when it did not reach the end. A first `go` leaves `--since` out, then
  gives it when the whole list was too long.
- `add-to-project`, `assign-type` and `set-complexity`, sent only when `get-ticket --json` and `get-issue-type` show that an interrupted creation left one out.

Finding and reviving a spike (#1531) asks two more:

- `find-tickets --type sf-spike --state all`: every issue of the type mapped to `sf-spike`, done or not, whoever created it, as `{complete, tickets: [{number: "<K>"}]}` with the full key in `number`.
  JQL `project = <P> AND issuetype = <mapped type>`, page by page to the last one; `complete: false` when it stopped before, a non-zero exit when the type is not mapped or a page fails, never an empty
  list. `workflow-cli.sh` compares the words itself, on what `get-ticket --json` gives for each key, so no JQL text search is needed.
- `update-status <K> "In progress"` on a closed issue moves it out of done and clears its resolution (see `close-ticket` above). `get-ticket --json` then gives `state: OPEN` and
  `boardStatus: In progress`, which is read back before the revival is announced. Without `get-ticket`, `update-status` cannot tell a decided spike, and only warns.

`workflow-cli.spike-search.spec.ts` runs both commands on a stub of this adapter whose tickets are keys.

Turning a ticket into a spike (#1588, `spike convert`) asks three more. It refuses a project whose code is not on GitHub, whose pull requests it cannot read:

- `list-children <K>`: every child of the issue, whatever its status, as `[{number: "<K>"}]`, all pages included; `[]` when it has none, a non-zero exit when a page fails.
- `get-issue-type <K>` exits 3 for an issue whose type maps to no `sf-*` type, and any other non-zero code for a failed read: the first is converted and recorded as `none`, the second refuses.
- `assign-type <K> sf-spike` gives the type when `SF_WORKFLOW_ROUTED` is `create-ticket` or `spike convert`, and otherwise exits 2 naming `workflow-cli.sh spike convert`. In a company-managed project
  the target type may have another workflow: the adapter keeps the status, or fails before it changes anything.

A quoted description is posted in parts of 20,000 characters at most. Whether Jira takes a comment of that length is to be proved on a site. `workflow-cli.spike-convert.spec.ts` runs it on the same
stub.

- **D5** `jira-cli.sh` in bash, curl and jq, with the commands and output of `github-projects-cli.sh`; the token comes from the OS keychain or a parsed credentials file, never the manifest or the
  command line.
- **D6** The full key everywhere (`feature/PROJ-123-…`, `feat(PROJ-123): …`, `Resolves PROJ-123`), driven by one ticket-key setting.

Delivery order in v1.6.0: the adapter contract first (pull request commands moved to their own GitHub layer, the guards held by `github-projects-cli.sh` moved up into `workflow-cli.sh`, a generic
ticket key), then the Jira adapter on top of it.

---

## 1. Summary

1. **The contract is wider than #431 says.** `workflow-cli.sh` reaches the board CLI through 25 commands and subcommands, and three TypeScript callers (`src/srs/bin/spawn.ts`,
   `src/srs/bin/apply-srs-update.ts`, `src/harness/ticket-labels.ts`) parse its output. Some parsing reads human output: `spawn.ts:201` reads the new ticket number out of `✓ Subtask #N linked`, and
   `spawn.ts:209` reads it out of `Epic #N created`.
2. **The contract mixes two systems.** `create-pr`, `ready-pr`, `draft-pr` and `local-ci-gate` are routed to the _board_ adapter (`workflow-cli.sh:2793-2803`), but they are operations on the code host
   (GitHub). With Jira, the board is Jira and the pull requests stay on GitHub, so these commands must leave the board contract.
3. **The ticket is assumed to be a positive integer almost everywhere.** About twenty regular expressions (`[1-9][0-9]*`, `^[0-9]+$`, `#(\d+)`), a JSON contract (`get-parent` must return `.number` as
   a number, `workflow-cli.sh:681`), the delegation ledger (`ticket: number`) and the generated commitlint configuration (`headerPattern: /^(\w*)\(#(\d+)\): (.*)$/`) all assume it. D6 is not a
   configuration choice: it is a refactor across the workflow layer, the SRS spawner, the harness and the scaffolds.
4. **Jira cannot hold two of our records as they are.** Labels cannot contain spaces, so `complexity: low` is not a valid Jira label. And REST v3 bodies are ADF, so the UI validation record cannot
   start with an HTML comment marker (`<!-- sf-ui-validation:v1 -->`, `github-projects-cli.sh:1335`). Recommendation: keep the logical label in the adapter's output and store `complexity:low` in Jira.
   Store machine-read records as **issue properties** (JSON, up to 32,768 characters, `PUT /rest/api/3/issue/{key}/properties/{propertyKey}`), with a readable ADF comment next to them.
5. **The Epic level cannot be created through REST, and on most plans it cannot be extended either.** `POST /rest/api/3/issuetype` only accepts `hierarchyLevel` -1 or 0. Team-managed spaces cannot
   create custom parent types. Adding a type to the Epic level is a Premium or Enterprise feature of company-managed spaces. So `sf-epic` must be a **logical type**, mapped to whatever type sits at
   hierarchy level 1 in the project and verified through `hierarchyLevel`. It cannot be a literal Jira type name.
6. **Jira stores the state, and three of its features can move a ticket without our guards:** UI drag and drop, Jira automation rules (including the GitHub for Jira "PR merged, then transition"
   recipes), and Smart Commit `#<transition>` commands. GitHub Projects has the same exposure today (the built-in "PR linked, then In progress" workflow). Recommendation: make every SaaSFoundry move
   legal in Jira (global transitions) and keep every guard in the CLI. Detect drift through an issue property that the CLI writes after each guarded transition.
7. **The existing `scaffolds/skills-templates/tools/jira/jira-cli.sh` is a sketch, not a base.** It calls `GET /rest/api/3/search`, which the OpenAPI document marks deprecated and "currently being
   removed". It builds JSON by interpolating strings into a heredoc (quoting breaks, and the summary can inject fields). It `source`s a credentials file. It never checks the transition result, and it
   exposes 5 of the 25 commands.

---

## 2. Contract inventory

### 2.1 How the workflow layer reaches the board

- `route_to_tool` (`workflow-cli.sh:64-85`) runs `.claude/skills/sf-tool-<tool>/<tool>-cli.sh <command> ...`. When that file is missing it falls back to `~/.claude/skills/tool-<tool>/<tool>-cli.sh`.
  The tool name comes from `.saasfoundry.json` → `workflow.tool`, typed `'github-projects' | 'jira' | 'notion' | 'linear' | 'none'` (`src/types.ts:215`).
- `get_current_status` (`workflow-cli.sh:115-139`) already lists `jira` among the tools it routes. It reads `status <t> --json` → `.status`, and falls back to a `Status: <x>` line.
- Capability allow-lists hardcode GitHub: `milestone_supported` (`:93-98`) and `ui_supported` (`:103-108`). Three checks refuse any other tool outright: `check_local_ci_guard` (`:1822`), `ai_status`
  (`:1954`) and `sync_pr_review` (`:2140`).
- Other consumers outside `workflow-cli.sh`:
  - `scripts/detect-complexity.sh:45-68` calls `get-ticket` and parses the `Title:` and `Description:` lines.
  - `src/srs/bin/spawn.ts:196-256` calls, through `workflow-cli.sh`, `create-subtask`, `create-epic`, `inspect-srs-tickets`, `link-subtask`, `add-to-project --json`, `retag` (→ `set-complexity`),
    `milestone show|create|assign|associate`.
  - `src/srs/bin/apply-srs-update.ts:71` calls `inspect-srs-tickets --no-parent`.
  - `src/harness/ticket-labels.ts:72-85` runs `bash <board cli> get-labels <n>` for `sf agents route --record`.
  - `src/harness/harness-settings.ts:37` hardcodes `BOARD_CLI` to the GitHub CLI path for the permission allow-list.
  - `src/harness/tool-call-guard.ts:242` (`SCRIPTS = workflow-cli.sh, github-projects-cli.sh`) and `:363-447` (nature label written by `gh issue edit` or `gh api`) only recognise GitHub forms.

### 2.2 Board commands, what each caller assumes

Exit codes follow `.claude/docs/exit-codes.md` (0 success, 1 error, 2 rule refusal). "Fail-open" means that a guard lets the move through when the read fails. "Fail-closed" means that it refuses the
move.

| #   | Command (adapter)                                                                           | Called from                                                                                                                                                                                        | Input                                                                                                | Output the caller parses                                                                                                                       | Failure semantics relied upon                                                                                                                             | Idempotent                                               | Guard / behaviour that relies on it                                                                          |
| --- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | `status <t> --json` (`gh-p:1045`)                                                           | `get_current_status` `wf:115`, so `status`, `next`, the nature guard `wf:509`, the Epic rollup `wf:1254`, the drafting checks `wf:2854`, the review and merge sync `wf:2113,2365`                  | ticket number                                                                                        | `{ticket:<number>, title, state, status, labels[]}`; only `.status` is read                                                                    | exit 1 and `error:"not-found"` when missing; legacy `Status:` line fallback                                                                               | read                                                     | the nature guard (current status = AI testing), the transition-drafting state checks, the sync of a PR event |
| 2   | `update-status <t> <status>` (`gh-p:1206`)                                                  | `wf:2670` after every guard; the rollup `wf:1264-1294`; `transition-drafting done` `wf:3007`                                                                                                       | ticket, status name (case-insensitive match on the board's options)                                  | the `✓` line (not parsed)                                                                                                                      | non-zero = no move; **Done also closes the issue** (`gh-p:1241-1253`)                                                                                     | yes (same status twice is a no-op write)                 | the end of the guarded transition; Done = closed (#920)                                                      |
| 3   | `get-labels <t>` (`gh-p:1313`)                                                              | the SRS guard `wf:294`, complexity `wf:435`, nature `wf:497`, UI `wf:619`, merge and review sync `wf:2106,2382`, `ticket-labels.ts:75`                                                             | ticket                                                                                               | one label per line, exact strings `complexity: <level>`, `nature:<n>`, `srs:<x>`, `ui`                                                         | **non-zero = fetch failed; exit 0 + empty = no labels** (comment at `gh-p:1319-1321`); fail-open in the interactive guards, fail-closed in the sync paths | read                                                     | the SRS, complexity, nature, UI-mockup, bundled-PR guards, the review and merge sync                         |
| 4   | `get-issue-type <t>` (`gh-p:1900`)                                                          | `get_ticket_issue_type` `wf:684`, so the complexity exemption `wf:445`, the Epic derived-status guard `wf:700`, the bundled-parent guard `wf:729`, the rollup `wf:1247`, the PR commands `wf:2797` | ticket                                                                                               | JSON object with `.name` string; compared with the literal `sf-epic`                                                                           | non-zero = unknown; only a positive `sf-epic` grants an exemption                                                                                         | read                                                     | the Epic exemptions and refusals                                                                             |
| 5   | `get-parent <t>` (`gh-p:1871`)                                                              | `get_native_parent_number` `wf:678`, so the bundled-parent guard `wf:722` and the rollup `wf:1246`                                                                                                 | ticket                                                                                               | JSON object whose **`.number` is a JSON number** (`wf:681`)                                                                                    | GitHub 404 (no parent) = exit 1; the rollup reads that as "no parent", the bundled guard as a refusal                                                     | read                                                     | the bundled-PR guard, the Epic rollup                                                                        |
| 6   | `list-incomplete-children <t>` (`gh-p:1524`)                                                | the children guard `wf:660`, the rollup `wf:1287`, docs `statuses/5-done.md:23`, `2c-spawning.md:24`, `SKILL.md:85`                                                                                | parent                                                                                               | JSON array `[{number, title, status\|null}]` of children not Done on the board                                                                 | **fail-closed**: any read or JSON error = exit 1                                                                                                          | read                                                     | the children guard (Done), the Epic → Done rollup                                                            |
| 7   | `comment <t> <file\|->` (`gh-p:1025`)                                                       | `announce_bypasses` `wf:319`, the local CI skip record `wf:1836`, `bootstrap` `wf:2606`                                                                                                            | ticket, Markdown body                                                                                | the `✓` line                                                                                                                                   | best effort, a failure is reported only                                                                                                                   | no (duplicates)                                          | the audit trail of escape hatches                                                                            |
| 8   | `get-ui-validation <t>` (`gh-p:1467`)                                                       | the UI guard `wf:623`                                                                                                                                                                              | ticket                                                                                               | one JSON line `{kind, mockup\|supplied, approvedBy?, date}` or nothing                                                                         | exit 1 = unreadable → **fail-closed**                                                                                                                     | read                                                     | the UI-mockup guard                                                                                          |
| 9   | `set-ui`, `clear-ui`, `record-ui-validation` (`gh-p:1345-1462`)                             | `wf:2813-2821` passthrough                                                                                                                                                                         | ticket (validated `^[1-9][0-9]*$`), options                                                          | `✓` lines                                                                                                                                      | 0/1                                                                                                                                                       | set/clear yes; record no (appends a comment)             | feeds the UI guard                                                                                           |
| 10  | `create-ticket <story\|task\|issue> <title> ...` (`gh-p:848`)                               | `wf:2805` passthrough, the agents                                                                                                                                                                  | type, title, `--body-file`, `--complexity`, `--nature`, `--milestone`, `--ui`, `--bypass-srs`        | `✓ Ticket #N created`, `Issue URL: <url>` (read by agents)                                                                                     | **2 = rule 8 refusal (SRS gate inside the adapter)**; 1 with a "finish with" list when a later step failed                                                | no                                                       | Rule 8, `nature:bundled-pr` refused at creation                                                              |
| 11  | `create-subtask <parent> <title> [body] ...` (`gh-p:520`)                                   | `spawn.ts:197` (via `wf:2805`)                                                                                                                                                                     | parent number, title, body, `--type epic\|story\|task\|issue`, `--milestone`, `--ui`, `--bypass-srs` | **regex `#(\d+)\s+linked`** (`spawn.ts:201`)                                                                                                   | 2 = rule 8; 1 = not created or not linked                                                                                                                 | no                                                       | Rule 8; the child inherits the parent's milestone (#617)                                                     |
| 12  | `create-epic <title> [body]` (`gh-p:761`)                                                   | `spawn.ts:205`                                                                                                                                                                                     | title, body, `--bypass-srs`                                                                          | **regex `Epic #(\d+) created`** (`spawn.ts:209`)                                                                                               | 2 = rule 8                                                                                                                                                | no                                                       | Rule 8                                                                                                       |
| 13  | `add-to-project <t> [--status S] --json` (`gh-p:1120`)                                      | `spawn.ts:226`, `create-ticket`                                                                                                                                                                    | ticket, start status                                                                                 | last line JSON `{ticket, action: added\|status-set\|kept, status}`                                                                             | 1 on unknown status                                                                                                                                       | yes (`kept` keeps an existing status)                    | spawned tickets always reach the board (#836, #1118)                                                         |
| 14  | `link-subtask <p> <c>` / `unlink-subtask <p> <c>` (`gh-p:1792,1836`)                        | `spawn.ts:223`, agents                                                                                                                                                                             | parent, child                                                                                        | `✓` lines                                                                                                                                      | refuses to reparent (exit 1); a no-op when already linked or unlinked                                                                                     | yes                                                      | duplicate clean-up (#1037)                                                                                   |
| 15  | `inspect-srs-tickets <p\|--no-parent> --fr ID=url ...` (`gh-p:1593`)                        | `spawn.ts:213`, `apply-srs-update.ts:71`                                                                                                                                                           | parent, FR ids and page URLs                                                                         | JSON array `[{number:"<string>", title, state: OPEN\|CLOSED, stateReason, boardStatus, parentNumber, issueType, url, srsLinks[], frIds[]}]`    | 1 on any read error                                                                                                                                       | read                                                     | spawn reconciliation (no duplicates, #1037)                                                                  |
| 16  | `set-complexity <t> <level>` (`gh-p:1260`)                                                  | `retag` `wf:2491`, `spawn.ts:237`, `create-ticket`                                                                                                                                                 | ticket, level                                                                                        | `✓`                                                                                                                                            | 1                                                                                                                                                         | yes (removes the other `complexity:` labels first)       | the complexity guard's input                                                                                 |
| 17  | `get-ticket <t>` (`gh-p:1933`)                                                              | `detect-complexity.sh:68`                                                                                                                                                                          | ticket                                                                                               | `Title: …`, `Description:` then the body as text                                                                                               | 1 when missing                                                                                                                                            | read                                                     | complexity suggestion                                                                                        |
| 18  | `milestone create\|list\|show\|scope\|assign\|associate\|readiness\|progress` (`gh-p:3037`) | `wf:2712-2791` (behind `milestone_supported`), `wf:2686` after Done, `spawn.ts:242-256`                                                                                                            | name, ticket, version page                                                                           | text; `show` **exit status** used as "exists" (`spawn.ts:243-249`); `create` exit 2 on a duplicate name; `readiness` exit 2 while work is open | see left                                                                                                                                                  | create no (refuses duplicates); assign and associate yes | the release report (never blocks)                                                                            |
| 19  | `list [status]` (`gh-p:2692`)                                                               | `wf:2805` passthrough, agents                                                                                                                                                                      | optional status                                                                                      | `#N [status] title` lines                                                                                                                      | 1                                                                                                                                                         | read                                                     | none                                                                                                         |
| 20  | `ensure-issue-types`, `assign-type`, `delete-issue-type` (`gh-p:2820-3006`)                 | `create-ticket`, `create-subtask` (best effort), setup                                                                                                                                             | type names from `workflow.issueTypes`                                                                | `✓` lines                                                                                                                                      | assign failures are non-fatal                                                                                                                             | ensure yes                                               | the `sf-*` chips                                                                                             |
| 21  | `get-complexity`, `cache-clear`                                                             | humans                                                                                                                                                                                             |                                                                                                      |                                                                                                                                                |                                                                                                                                                           |                                                          | none                                                                                                         |
| 22  | `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate` (`gh-p:2495-2661`)                     | `wf:2793-2803`, the local CI guard `wf:1829`                                                                                                                                                       | ticket, `--draft`, `--head`, `--pr`, `--skip-local-ci`                                               | PR URL; exit status                                                                                                                            | ready-pr gated on green local CI                                                                                                                          | create-pr yes (reuses the open PR)                       | **code host, not board**                                                                                     |

`wf` is `.claude/skills/sf-workflow/workflow-cli.sh`. `gh-p` is `.claude/skills/sf-tool-github-projects/github-projects-cli.sh`.

### 2.3 Direct `gh` and `git` use in the workflow layer (stays on the code host)

These calls do not go through the board adapter, and a Jira project keeps them, because the code still lives on GitHub:

- **The PR guards:** `get_pr_for_ticket` `wf:1327-1408` (`gh pr list` with `closingIssuesReferences`), `check_pr_existence_guard` `wf:1717`, `check_pr_merged_guard` `wf:1550`, `resolving_pr_owner`
  `wf:919`, `release_branch_tickets` `wf:847`, the release checks `wf:1459-1540` (`gh api repos/.../git/commits`, `compare`).
- **The AI testing statuses:** `ai_status` `wf:1946-1990` (PR comment, commit status).
- **The event sync** (GitHub Actions): `sync_pr_review` `wf:2129`, `sync_pr_merge` `wf:2015`. They read the PR, then call the _guarded_ `update-status` (`wf:2125`, `wf:2398`). With Jira, these Actions
  need Jira credentials as repository secrets.
- **The pushed-commits guard** `wf:937` (git only, plus `gh pr list` for RC branches).

With Jira, the ticket-to-PR association these guards use loses GitHub's native half (`closingIssuesReferences` only knows GitHub issues). It falls back to the branch name and the `Resolves <ticket>`
body line, both of which need D6.

### 2.4 Guards and rules implemented _inside_ the GitHub adapter (to move up or to duplicate)

- **Rule 8, the SRS ticket gate:** `srs_gate_refuses` and the refusal tail (`gh-p:474-514`), called by `create-ticket`, `create-subtask` and `create-epic`.
- **Nature refusals at creation:** `create-ticket` refuses `--nature bundled-pr` and `--type epic` (`gh-p:891-919`).
- **Done means closed** (`gh-p:1238-1253`).
- **Milestone inheritance** by a child (`gh-p:719-734`).
- **The local CI gate** (`gh-p:2322-2467`), which is code host.

Under D1 these belong to the workflow layer, so that every adapter gets them. Rule 8 is the costly one to duplicate.

_Done in #1543:_ Rule 8, the nature refusals at creation and the milestone a child inherits moved to `ticket-rules.sh`, a file of the workflow skill that `workflow-cli.sh` applies before it routes
`create-ticket | create-subtask | create-epic` to any adapter; the GitHub adapter keeps its board writes and "Done closes the issue, any other status reopens it", and refuses a creation that did not
come through `workflow-cli.sh`. A Jira adapter receives the three commands with `SF_TICKET_SRS_EXEMPT` and `SF_TICKET_MILESTONE` already decided, and has nothing to implement for the rules.

### 2.5 Where the other adapters diverge

- **Notion** (`scaffolds/skills-templates/tools/notion/notion-cli.sh`) exposes only generic page and database commands: `search`, `page`, `page-content`, `create-page`, `update-page`, `archive-page`,
  `database`, `query-database`, `create-database`, `comments`, `add-comment`, `users`, `me` (`:155-252`). It implements none of rows 1 to 22. Consequences:

  - `status` falls back to an empty status.
  - `get-labels` fails, so the complexity, SRS, nature and UI guards **fail open** (`wf:379,435,518,619`).
  - `list-incomplete-children`, `get-parent` and `get-issue-type` fail, so the children guard refuses Done.
  - `update-status` is an unknown command.

  `src/tools/notion/` is the **SRS** adapter (`srs.adapter.ts`, `page-content.renderer.ts`), not a board adapter.

- **Linear** (`.../tools/linear/linear-cli.sh:338-350`) names its commands differently (`create-issue`, `create-sub-issue`) and has `update-status`, `status` and `list` only.
- **Jira (current template)** has `create-subtask`, `update-status` (by transition, see section 1, point 7), `transition`, `status` (text only, no `--json`) and `list`. Its credentials resolution
  (`skillsAccounts.jira` → a per-account `.env` that is `source`d) and the `sf workflow` prompt (`src/prompts/workflow.prompts.ts:1128-1143`: `projectUrl = https://<domain>/browse/<KEY>`, key regex
  `^[A-Z]+$`) are the only Jira wiring that exists today. The key regex is too strict: Jira keys accept digits and underscores after the first letter.

### 2.6 Proposed shape of the contract (input to the SRS)

1. **A required core**, without which a tool cannot be selected:

   - `status --json`, `update-status`, `get-labels`, `get-issue-type`, `get-parent`, `list-incomplete-children`, `comment`
   - `create-ticket`, `create-subtask`, `create-epic`, `add-to-project`, `link-subtask`, `unlink-subtask`
   - `set-complexity`, `get-ticket`, `inspect-srs-tickets`

   As built in #1503, the core is narrower than this list: it holds only what a guard or a rule of `workflow-cli.sh` reads through (`status`, `update-status`, `get-labels`, `get-issue-type`,
   `get-parent`, `list-incomplete-children`). The tickets (`create-*`, `get-ticket`, `edit-ticket`, `comment`, `add-to-project`, `list`), the complexity label, the hierarchy (`link-subtask`,
   `unlink-subtask`) and the SRS inspection are capabilities, declared under `optional` and asked for one command at a time, so that an adapter that lacks one is refused for that command alone. The
   rule for growing the core, and for the version, is in `.claude/docs/exit-codes.md`, "Board adapters".

2. **Optional capabilities**, declared by the adapter (a `capabilities` command printing JSON) instead of the hardcoded `milestone_supported` and `ui_supported` lists: `milestone`, `ui`,
   `issue-types`, and `label` (#1437): `label ensure <name> [--description <text>]`, which `sf workflow line create --stream` calls to make the label the tickets of a stream carry, and which prints
   `created` or `already` (the Jira adapter maps it onto a label, which Jira creates on first use, so it prints `already`). The `milestone` capability includes three reads the lines depend on (#1433,
   #1434, #1436): `milestone list [--state open|closed|all] --json`, which `sf workflow line list` reads to confirm and order the lines, `milestone of <ticket>`, which `workflow-cli.sh base-branch`
   reads to find the line a ticket belongs to, and which the Done guard reads (#1435) to accept a pull request merged into a line, and `milestone open-tickets <name> --json`, which
   `sf workflow line gate` reads to refuse the freeze or the release of a line whose milestone still holds an open ticket. An adapter that implements none of them leaves every ticket on the PR target
   and every line free to go ahead, and the CLI says so on stderr; one without `milestone of` cannot pass Done on a line.
3. **Machine output for every write:** `--json` on every create command, returning `{ticket, url}`, so that `spawn.ts` stops parsing `✓` lines.
4. **The ticket becomes an opaque string everywhere.** Its JSON fields are strings (`ticket`, `parent.ticket`), with `number` kept for GitHub compatibility during a deprecation window.
5. **A `snapshot <t> --json` read** (status, labels, logical type, parent, fix versions in one call). One `update-status` today makes up to seven board reads (`get-labels` five times,
   `get-issue-type`, `status`). On Jira each is a REST call. One `GET /rest/api/3/issue/{key}?fields=status,labels,issuetype,parent,fixVersions` serves all of them.
6. **The PR commands move out of the board contract** into a code-host layer: the GitHub PR functions extracted from `github-projects-cli.sh`, called by `workflow-cli.sh` directly whatever the board.

---

## 3. Mapping, command by command, onto Jira Cloud REST v3

Base: `https://<site>/rest/api/3/...` with a classic API token. With a scoped token or OAuth, the same paths go through `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/...` (see 3.10). `<K>`
is the issue key and `<P>` the project key.

### 3.1 Command mapping

| Command                                           | Jira REST v3                                                                                                                                                                                                                                                               | Hard cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status --json`                                   | `GET /issue/<K>?fields=summary,status,labels,issuetype,parent,resolution`                                                                                                                                                                                                  | Map `fields.status.id` (stable) to the logical status through the declared mapping (D2); never compare names directly. `state` (OPEN/CLOSED) = `status.statusCategory.key == "done"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `update-status <K> <S>`                           | `GET /issue/<K>/transitions?expand=transitions.fields`, pick the transition whose `to.id` is the mapped status, then `POST /issue/<K>/transitions {"transition":{"id":…}}` (204)                                                                                           | **No direct status write exists.** An empty list means no transition from the current status, or no _Transition issues_ permission (the doc says the list is then empty, so the two cannot be told apart without `GET /mypermissions`). A transition with a screen can require fields, a validator can refuse it, and a condition can hide it. **Global any-to-any transitions in the SaaSFoundry workflow remove all three** (D1). When several transitions lead to the same status, pick the one without required fields. After the POST, read the status back and compare (the doc returns 204 with no body). Done: `resolution` is set by the workflow (company-managed: transition screen or post-function; team-managed: **[proof]**). GitHub's "close on Done" becomes "status category Done". |
| `get-labels <K>`                                  | `GET /issue/<K>?fields=labels`                                                                                                                                                                                                                                             | **Jira labels cannot contain spaces.** Store `complexity:low`, and the adapter prints `complexity: low`, so that every consumer (`wf:423,436`, `ticket-labels.ts:79-81`) is unchanged. `nature:*`, `srs:*` and `ui` are valid as they are. Keep the exit semantics: non-zero on a read error, 0 and empty when there are no labels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `set-complexity`                                  | `PUT /issue/<K> {"update":{"labels":[{"remove":"complexity:bug"},…,{"add":"complexity:low"}]}}`                                                                                                                                                                            | One atomic edit (GitHub needs several calls). Needs _Edit issues_. In company-managed spaces, the Labels field must be on the edit screen **[proof]**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `get-issue-type`                                  | `GET /issue/<K>?fields=issuetype` → `{id, name, hierarchyLevel}`                                                                                                                                                                                                           | Return the **logical** name (`sf-epic`, `sf-story`, …) from the mapping. `hierarchyLevel == 1` is the check for `sf-epic` (D4). The logical type of a sub-task is kept in an issue property `sf` (`{"type":"story"}`), because the Jira type is "Subtask".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `get-parent`                                      | `GET /issue/<K>?fields=parent`                                                                                                                                                                                                                                             | The unified `parent` field replaces Epic Link and Parent Link in both project kinds (the deprecation of the Epic Link and Parent Link fields). No parent = field absent, which is not a failure: the contract must return a distinct "none" (exit 0, `null`) instead of GitHub's 404-as-exit-1. Output `{ticket:"<K>"}` (string).                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `list-incomplete-children`                        | `POST /search/jql {"jql":"parent = <K> AND statusCategory != Done", "fields":["summary","status"], "maxResults":100}`, then follow `nextPageToken`                                                                                                                         | Use `/search/jql` (the enhanced search). `/search` is deprecated and "currently being removed". No total count is returned, so paginate until there is no `nextPageToken`. JQL `parent =` covers the Epic's children and a Story's sub-tasks. Compare against the **mapped** Done status, not the category, if a team maps "Done" to a non-final status (D2 verification refuses that). Search is eventually consistent: a child created seconds earlier may be missing **[proof]**, so union with the children read from `GET /issue/<K>?fields=subtasks` for sub-tasks.                                                                                                                                                                                                                             |
| `comment <K> <file>`                              | `POST /issue/<K>/comment {"body": <ADF doc>}`                                                                                                                                                                                                                              | Markdown to ADF conversion is needed (3.6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `create-ticket <type> <title>`                    | `POST /issue {"fields":{"project":{"key":"<P>"},"issuetype":{"id":<mapped>},"summary":…,"description":<ADF>,"labels":[…],"fixVersions":[{"id":…}]}}`                                                                                                                       | One call instead of GitHub's four or five (type, labels and milestone travel in the create). Required fields per type and project: `GET /issue/createmeta/<P>/issuetypes/<id>`. Read it at setup (D2) and refuse a mapping whose type requires fields we do not send. The initial status is the workflow's initial status, which must map to Backlog (verified). Rule 8 runs before the call (moved up, 2.4).                                                                                                                                                                                                                                                                                                                                                                                         |
| `create-subtask <parent> <title> --type t`        | Same `POST /issue` with `"parent":{"key":"<parent>"}`                                                                                                                                                                                                                      | **The hierarchy constrains the type.** Under the Epic-level type, a child is level 0 (Story, Task, Bug). Under a level 0 issue, a child **must** be the level -1 sub-task type. Under a sub-task, nothing. `--type epic` under anything has no equivalent below Premium (custom levels above Epic only). The adapter picks the Jira type from the parent's level and records the logical type in the `sf` issue property. GitHub's free nesting (Story under Story, used by `nature:bundled-pr` children) becomes Story → Subtask.                                                                                                                                                                                                                                                                    |
| `create-epic <title>`                             | `POST /issue` with the level 1 type, no parent                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `add-to-project <K> --status Backlog --json`      | Usually a no-op: every Jira issue of the project has a status. Read the status: if it maps to Backlog → `kept`; if the issue is in another project → refuse                                                                                                                | The `added` and `status-set` actions do not happen on Jira. Keep the JSON shape. A company-managed **board** can filter issues out (board filter), but the board is not the source of truth (D2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `link-subtask <p> <c>`                            | Read `fields.parent`; when it is absent, `PUT /issue/<c> {"fields":{"parent":{"key":"<p>"}}}`                                                                                                                                                                              | Refuse to reparent, as today. Changing a level 0 issue into a sub-task (to hang it under a Story) is a _move/convert_, not a field edit. Refuse it and say so. Whether parent can be set by `PUT` on every level is **[proof]**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unlink-subtask <p> <c>`                          | `PUT /issue/<c> {"fields":{"parent":null}}`                                                                                                                                                                                                                                | A sub-task cannot exist without a parent, so refuse for level -1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `inspect-srs-tickets`                             | `POST /search/jql` with `jql: project = <P> AND (text ~ "\"FR-X-001\"" OR …)`, plus the native children of the parent                                                                                                                                                      | `text ~` searches summary, description, comments and environment with Jira's tokenizer. FR ids with dashes need phrase quoting, and URLs inside ADF descriptions may not be tokenized **[proof]**. More robust: on create, store the FR ids and page URLs in an issue property `sf.srs` (`{"frIds":[…],"pages":[…]}`), which is searchable in JQL once indexed (`issue.property[sf.srs].frIds = "FR-X-001"`, **[proof]**: an app-free property index needs a Connect or Forge descriptor, so it may not be queryable). Fallback: extract text from the ADF and scan it locally, as today. `stateReason not_planned` maps to `resolution` ∈ {Won't Do, Duplicate}.                                                                                                                                     |
| `get-ticket`                                      | `GET /issue/<K>?fields=summary,description`                                                                                                                                                                                                                                | ADF to text (3.6) so that `detect-complexity.sh` keeps grepping plain text.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `milestone create <name> [--due] [--description]` | `POST /version {"projectId":…,"name":…,"releaseDate":"YYYY-MM-DD","description":…}`                                                                                                                                                                                        | Needs _Administer projects_ (classic scope `manage:jira-project`). In a team-managed space the **Releases** feature must be on (`GET/PUT /project/<P>/features`). Names are unique per project. Refuse a duplicate first (`GET /project/<P>/versions`), as today (exit 2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `milestone list\|show`                            | `GET /project/<P>/versions` (`released`, `archived`, `releaseDate`), `GET /version/<id>/relatedIssueCounts`                                                                                                                                                                | GitHub's open and closed counts become a JQL count: `fixVersion = <id> AND statusCategory = Done` against `fixVersion = <id>`. `unresolvedIssueCount` depends on `resolution`, which may stay empty on Done **[proof]**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `milestone scope`                                 | `POST /search/jql {"jql":"fixVersion = <id>"}`                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `milestone assign <K> <name>`                     | `PUT /issue/<K> {"fields":{"fixVersions":[{"id":…}]}}`                                                                                                                                                                                                                     | `fixVersions` is **multi-valued**. `set` replaces, which matches GitHub's single milestone. Read back and compare, as today. Fix version on sub-tasks **[proof]**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `milestone associate <name> <page>`               | GitHub stores the pages in the milestone description behind a marker. Jira versions have no entity properties (none in the REST v3 OpenAPI). Use a **project property** `sf.milestones` = `{ "<versionId>": ["<page>", …] }` (`PUT /project/<P>/properties/sf.milestones`) | The version description length limit is undocumented in the pages read **[proof]**. The property avoids it and the marker parsing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `milestone readiness\|progress`                   | JQL counts as above                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `set-ui`, `clear-ui`                              | `PUT /issue/<K> {"update":{"labels":[{"add":"ui"}]}}`                                                                                                                                                                                                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `record-ui-validation`                            | `PUT /issue/<K>/properties/sf.ui-validation` with the JSON record, plus an ADF comment for humans                                                                                                                                                                          | **The HTML comment marker cannot survive ADF.** The property is the record and the comment is the explanation. The property holds the latest record. Keep a history array if the audit trail matters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `get-ui-validation`                               | `GET /issue/<K>/properties/sf.ui-validation`                                                                                                                                                                                                                               | 404 = no record (exit 0, empty); any other error = exit 1 (fail-closed, as today).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `list [status]`                                   | `POST /search/jql {"jql":"project = <P> [AND status = <id>] ORDER BY key"}`                                                                                                                                                                                                | Print the key instead of `#N`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ensure-issue-types`                              | `GET /issuetype/project?projectId=…` (verify only); creating types: see D3/D4                                                                                                                                                                                              | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `create-pr` and the rest of row 22                | unchanged (GitHub)                                                                                                                                                                                                                                                         | The PR title and body use the key (D6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**The three reads of the lines (#1433, #1434, #1436).** A line is a milestone with a branch, so the adapter answers three more questions than the table above maps.
`milestone list [--state open|closed|all] --json` prints the milestones with their title, state and due date (`GET /project/<P>/versions`: `released` gives the state, `releaseDate` the due date).
`milestone of <ticket>` prints the title of the ticket's milestone, and nothing when it has none (`GET /issue/<K>?fields=fixVersions`). `fixVersions` is multi-valued, so the adapter has to choose:
refuse a ticket with several fix versions (like GitHub's single milestone, one ticket is in one line), or take the earliest unreleased one and say so. That choice is part of the contract, to settle
before the adapter is written; until then a Jira project reads every ticket as one with no milestone, which keeps its pull requests on the PR target. `milestone open-tickets <name> --json` prints
`[{ticket, title, url, parent}]` for the open tickets of one milestone, and exits 1 with nothing on stdout when it cannot answer whole, because the gate refuses a project that has milestones on a list
it could not read: JQL `fixVersion = <id> AND resolution = Unresolved` (`POST /search/jql`, followed through `nextPageToken`), `parent` from `fields.parent.key`, and a list shorter than
`issuesUnresolvedCount` (`GET /version/<id>/unresolvedIssueCount`) is the same refusal GitHub gives when its issue index lags. Until it exists, the `milestone` capability is absent and the gate passes
(`no-milestones`): a Jira project waits for no milestone.

### 3.2 Transitions against a direct status write

GitHub Projects writes a single-select field, so any value can follow any value, and the guards are the only rules. In Jira a status is reached through a workflow transition available _from the
current status_. The consequences:

- **The SaaSFoundry moves must all exist in the Jira workflow.** The Solo moves are Backlog → In progress → AI testing → In review → Done, plus the backward moves the workflow uses:

  - In review → AI testing (`draft-pr`)
  - AI testing → In progress (a failed test plan)
  - any → Backlog (the complexity guard allows it, `wf:432`)
  - In progress → Done (`transition-drafting done`, `wf:3007`)
  - AI testing → Done (`nature:bundled-pr`)
  - the Epic rollup Backlog → In progress → Done (`wf:1238-1299`)

  A team's own workflow rarely has all of them. D2 verification must enumerate them. Jira only lists transitions available from the issue's _current_ status, so the full graph is read through
  `GET /rest/api/3/workflows/search` (or `POST /workflows` with the workflow ids), not through `/issue/{key}/transitions`.

- **Global transitions** ("all statuses can transition to this status") make the graph complete. They are the default of team-managed workflows and can be declared through `POST /workflows/create`. A
  project SaaSFoundry provisions uses them for all five statuses (D3).
- **Each transition is one call more** (GET the transitions, then POST), plus a read-back.

### 3.3 Board columns against statuses

- In a team-managed space each board column is a status. In company-managed spaces a column holds one or more statuses, configured on the board, apart from the workflow, and a status mapped to no
  column is invisible on the board. A board's filter can also hide issues.
- The adapter reads and writes **statuses only** and never reasons about columns. Setup verification reads the board configuration (`GET /rest/agile/1.0/board?projectKeyOrId=<P>`, then
  `GET /rest/agile/1.0/board/<id>/configuration`) and **warns** when a mapped status sits in no column or two logical statuses share a column. These are display problems, not contract violations.
- Prefer a **Kanban** template. In a Scrum board "backlog" means "in no sprint", which is not a status. A Scrum board makes SaaSFoundry's Backlog status ambiguous.

### 3.4 Issue types and the Epic level

- REST can create types at **level 0 or -1 only** (`IssueTypeCreateBean.hierarchyLevel`: "-1 for Subtask, 0 for Base"). It needs _Administer Jira_ (classic scope `manage:jira-configuration`) and
  creates **global** types, so company-managed spaces only. They reach a project through an issue type scheme (`POST /issuetypescheme`, `PUT /issuetypescheme/project`). That is a Jira-admin operation,
  and a shared scheme affects every project that uses it.
- **Team-managed spaces:** "You can add up to 30 work types." "You can't create custom 'parent' or 'subtask' work types." "You must use the suggested Epic work type" for roadmaps and reports. The
  permission is _Administer spaces_ (Atlassian support, "Set up work types in team-managed spaces"). The REST v3 document has no operation that creates a project-scoped type (no `scope` on
  `IssueTypeCreateBean`), so in a team-managed space a custom type is a UI step **[proof: confirm no REST path]**.
- **Company-managed hierarchy:** adding work types to the Epic level, and adding levels above Epic, are "only available as part of Jira Cloud Premium and Enterprise". Changes "apply to all
  company-managed spaces in your site" and "cannot be undone". Levels can be renamed (Atlassian support, "Configure the work type hierarchy").
- `GET /rest/api/3/project/{projectId}/hierarchy` returns Epic (1), the base types (0) and Subtask (-1) of a team-managed project. `GET /issuetype/project?projectId=` returns each type with its
  `hierarchyLevel` for both kinds. These two reads are the D4 verification.

### 3.5 Parent links

The `parent` field is the one parent-child model for both project kinds (the deprecation of Epic Link and Parent Link in REST and webhooks). Set it on create or by `PUT /issue`. JQL `parent = <K>`
lists the children. The constraints are the hierarchy levels (3.4): a child is one level below its parent, so GitHub's any-issue-under-any-issue becomes Epic → standard → sub-task.

### 3.6 ADF bodies and comments

- REST v3 `description` and comment `body` are Atlassian Document Format (JSON). REST v2 still takes wiki markup strings, but mixing versions doubles the test surface. Recommendation: v3 only.
- **Markdown to ADF** is needed for:

  - ticket bodies (the type skeletons of `render_skeleton_body`, `gh-p:309-461`)
  - `--body-file`
  - the bypass and srs-exempt comments
  - the test report the agent posts

  A minimal converter covers what the harness writes: headings, paragraphs, bullet and ordered lists, fenced code (`codeBlock` with a language), inline code, bold, links. It can be pure `jq`, or a
  TypeScript helper of the `sf` CLI (D5). Tables are the hard case: ADF `table` exists, but the cost is high. Render them as a code block in v1.

- **ADF to text** is needed for `get-ticket` (`detect-complexity.sh`) and `inspect-srs-tickets` (URLs live in `link` marks or `inlineCard` nodes, not in the text).
- **Machine-read data never lives in a comment** on Jira: issue properties (32,768 characters of JSON, _Edit issues_) and project properties.

### 3.7 `PROJ-123` against `#123` (branch naming, commit format, commitlint)

| Place                           | Today                                          | What reads it                                                                                                                                                                                                                                                                        |
| ------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workflow.branchNaming`         | `feature/{N}-{description}`                    | `DELIVERY_BRANCH_JQ_DEFS` `wf:759-779`: `{N}` becomes `[1-9][0-9]*` or `(?<ticket>[1-9][0-9]*)`; `sync_pr_merge` `wf:2058-2065` (same pattern, again)                                                                                                                                |
| `workflow.commitFormat.pattern` | `<type>(#<ticket>): <description>`             | the generated commitlint `headerPattern: /^(\w*)\(#(\d+)\): (.*)$/` and the `ticket-reference` rule `/^#\d+$/` (`scaffolds/overlays/monorepo/root/commitlint.config.mjs:8-15,47`, same in `multirepo/api` and `multirepo/web`); RC tie `wf:878` `^[[:alnum:]_.-]+\(#([1-9][0-9]*)\)` |
| PR title                        | `[#N] <title>` (`gh-p:2563`)                   | `RELEASE_TIE_JQ_DEFS` `wf:810-816`, `release_branch_tickets` `wf:861`                                                                                                                                                                                                                |
| PR body                         | `Resolves #N` / `Closes #N` (`gh-p:2560-2561`) | `PR_RESOLVES_JQ_DEFS` `wf:784-789`, `sync_pr_merge` `wf:2079,2093-2097`                                                                                                                                                                                                              |
| Ticket arguments                | number                                         | `bootstrap` `wf:2539`, `record_status_event` `wf:226`, `set-ui` and the other UI commands `gh-p:1346,1382,1468`, `milestone assign` `gh-p:3139`                                                                                                                                      |
| Ledger and routing              | `ticket: number`                               | `src/harness/delegation-ledger.ts:103,129,145,170,516`, `src/commands/agents.ts:395` (`--ticket <number>`)                                                                                                                                                                           |
| SRS spawner                     | `#(\d+)`                                       | `spawn.ts:201,209,745`                                                                                                                                                                                                                                                               |
| `sf workflow` prompt            | key `^[A-Z]+$`                                 | `src/prompts/workflow.prompts.ts:1140`                                                                                                                                                                                                                                               |

The GitHub for Jira app links a branch, commit or PR to an issue when the **key** appears in the branch name, the commit message or the PR title. A key in square brackets (`[ABC-123]`) in a GitHub
comment becomes a link. Smart Commits only accept the default key format ("two or more uppercase letters, followed by a hyphen and the work item number"), and run `#comment`, `#time` and
`#<transition>` commands (Atlassian support, "Reference work items in your development work", "Process work items with smart commits"). A bare `#123` in a GitHub PR title autolinks to GitHub issue or
PR 123 of the repository, which is wrong for a Jira project.

### 3.8 Pull request linking

- The GitHub for Jira app (installed by a Jira admin, connected to the GitHub organisation) shows branches, commits, PRs, builds and deployments in the issue's Development panel. It needs the key in
  the branch, commit or PR title. It is display only for our purposes. The guards keep reading GitHub directly (2.3).
- **Risk:** the app and Jira automation offer "PR merged, then transition issue" rules, and Smart Commits can run `#<transition>` from a commit message. Both move a Jira status **without the guards**.
  Recommendation: document that Smart Commit transitions and PR-driven transition automations are disabled on a SaaSFoundry project. The drift check (D1) reports any move it did not make.
- `sync-pr-review` and `sync-pr-merge` (GitHub Actions) become the only automatic movers. They need `JIRA_SITE`, `JIRA_EMAIL` and `JIRA_API_TOKEN` (or a scoped token and cloud id) as **repository
  secrets**, and the `if [[ $WORKFLOW_TOOL == github-projects ]]` refusal at `wf:2140` has to go.

### 3.9 Labels against custom fields for `complexity:` and `nature:`

|                     | Labels                          | Custom select field                                                                                          |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Creation            | none (free text)                | company-managed: a Jira admin creates the field and its contexts; team-managed: project admin, project-local |
| Values enforced     | no (the adapter validates)      | yes                                                                                                          |
| Both project kinds  | yes                             | different APIs per kind                                                                                      |
| JQL                 | `labels = "complexity:low"`     | `cf[123] = low` (needs the id)                                                                               |
| Consumers unchanged | yes, with the space translation | the adapter prints synthetic `complexity: <v>` lines                                                         |

Recommendation: **labels by default**, with the space removed (`complexity:low`) and translated back by the adapter. D2 lets a team declare a custom field per axis
(`{"complexity": {"field": "customfield_10050"}}`) instead. `get-labels` keeps its line contract either way. The nature labels stay developer-only: the tool-call guard must learn the Jira forms
(`jira-cli.sh … --nature`, `curl …/rest/api/3/issue … "nature:internal"`, `acli … --labels nature:internal`).

### 3.10 Authentication

| Method                                | How it is called                                                                                                                                          | Fit                                                                                                                                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Classic API token** (email + token) | HTTP Basic on `https://<site>/rest/api/3`                                                                                                                 | Simplest. Acts with **all** the user's permissions. Expiry 1 to 365 days.                                                                                                                                                     |
| **Scoped API token**                  | HTTP Basic (email + token) on `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3`; the cloud id is read once from `https://<site>/_edge/tenant_info` | Least privilege. Scopes are chosen at creation and cannot be changed afterwards. Service accounts can only use scoped tokens. A recent community report describes 401s on project endpoints with granular scopes **[proof]**. |
| **OAuth 2.0 (3LO)**                   | an app registered in the developer console, authorization code flow, refresh tokens, the same gateway URL                                                 | Built for multi-user apps. A browser flow and a client secret per installation are too heavy for a repository CLI.                                                                                                            |

Recommendation (D5): support both token kinds, prefer the scoped token, never 3LO in v1. Resolve the base URL from the token kind.

### 3.11 Rate limits

The Jira Cloud rate-limiting page describes:

- an hourly **points** quota (core object reads and writes cost 1 point, identity and access 2), with per-endpoint **burst** limits;
- HTTP 429 with `Retry-After`, and `RateLimit-*` headers (the `Beta-` prefix dropped at enforcement, March 2026).

The points model targets apps. How it applies to user API-token traffic is not spelled out in the pages read **[proof: record the headers]**. Our volume is small (one `update-status` ≈ 3 to 4 calls
with `snapshot`). The heaviest path is `sf srs spawn` of a large version: use `POST /issue/bulk` (up to 50 issues a call, **[proof]**) and honour `Retry-After`, as `inspect-srs-tickets` already does
for GitHub search (`gh-p:1676-1692`).

### 3.12 The Atlassian remote MCP server and `acli`, evaluated against `jira-cli.sh`

|                                             | `jira-cli.sh` (REST via curl and jq)        | Atlassian Rovo MCP server                                                                                                                            | `acli`                                                                                                                 |
| ------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Callable from `workflow-cli.sh` and TS bins | yes                                         | **no**: MCP tools are called by the agent, not by shell scripts, so guards would become prose                                                        | yes (a binary)                                                                                                         |
| Guards enforceable                          | yes                                         | no                                                                                                                                                   | yes, but everything outside its commands needs REST anyway                                                             |
| Auth                                        | token from the keychain or credential store | OAuth 2.1 (recommended); API token only "if your organization admin has enabled it"                                                                  | API token piped to `acli jira auth login`, or `--web` OAuth; the storage location is undocumented in the page read     |
| Coverage                                    | everything in section 3.1                   | read and transition work items, search, comments; the tool set "may vary" (dynamic); issue properties, versions and workflow provisioning not listed | work items (create, transition, edit), projects; properties and workflows: not documented                              |
| Cost and lifecycle                          | none                                        | Rovo credits per call                                                                                                                                | "Teamwork Graph CLI is now Atlassian's recommended CLI"; acli "remains supported for now, but we plan to deprecate it" |
| Machine output                              | our own JSON contract                       | tool JSON                                                                                                                                            | `--from-json` input documented; JSON output not confirmed                                                              |
| Extra dependency                            | `curl`, `jq` (already required)             | an MCP client config per host                                                                                                                        | a binary per platform                                                                                                  |

Verdict:

- `jira-cli.sh` is the adapter.
- The MCP server is an optional _read_ aid for agents (looking up a ticket in conversation), never on the guarded path. AGENTS.md's provider-agnostic rule is better served by a shell contract than by
  a host feature.
- `acli` brings a dependency Atlassian already plans to deprecate.

---

## 4. Decisions to submit to the developer

Each decision lists the options, the recommended one and why. "Developer's leaning" repeats the brief. The developer's answer is to be recorded on #1402 (acceptance).

### D1. Where the guards live

- **A.** Guards in our CLI; Jira only stores the state. _(developer's leaning)_
- **B.** Guards as Jira workflow conditions and validators. These exist in company-managed workflows only, need a Jira admin, and cannot see git, the PR, the local CI or the SRS.
- **C.** Hybrid: CLI guards, plus a Jira workflow that restricts transitions to a service account.

**Recommended: A, plus two additions.**

- (a) The SaaSFoundry workflow uses global transitions, so Jira never refuses a move the guards allowed. This removes Jira-side failure modes (screens, validators) from the guarded path.
- (b) A **drift check**: after each guarded transition the CLI writes an issue property `sf.workflow = {status, at, by:"workflow-cli"}`. `status` and `update-status` warn (and the sync paths refuse)
  when Jira's status differs from it, which reveals a UI drag, an automation or a Smart Commit.

Why: B cannot express most guards (pushed commits, PR merged, local CI). C locks the developer out of their own board and needs a service account. Consequence: Rule 8, the Done-closes behaviour and
the creation-time nature refusals move from `github-projects-cli.sh` to `workflow-cli.sh` (2.4), so that every adapter inherits them.

### D2. A declared and verified mapping onto a team's existing Jira

- **A.** Require exact names (statuses `Backlog`, …, types `sf-*`).
- **B.** Declare a mapping in the manifest, verify it at setup and on demand, and create nothing in a Jira the team owns. _(developer's leaning)_
- **C.** Guess by status category and type names at run time.

**Recommended: B.**

What the mapping holds:

- logical status → Jira status **id** (with the name for display)
- logical type → Jira type id (`sf-epic` must resolve to `hierarchyLevel 1`, plus a level -1 type for sub-tasks)
- the `complexity` and `nature` storage (labels by default, or a declared field)
- the project key
- the account name for credentials (D5)

What `jira-cli.sh verify` checks, refusing setup on any failure:

1. Each mapped status belongs to the workflow of each mapped type.
2. Every SaaSFoundry move of 3.2 has a transition, read from the workflow graph.
3. No mapped type requires a field we do not send (`createmeta`).
4. Fix versions are enabled, when milestones are used.
5. Labels are editable.
6. The token reads and writes what the commands need (one read, plus a property write on a dry-run issue, or `GET /mypermissions`).

Board columns are a warning only (3.3).

Why: ids survive renames, and setup-time refusal replaces run-time surprises.

Manifest impact: a new optional `workflow.jira` block (additive). Read `.claude/docs/migration-framework.md` before touching `src/types.ts` and the schema. An additive optional block needs a schema
delta, and a numbered migration only if an existing field is renamed or reshaped (D6 may do that to `commitFormat`).

### D3. What SaaSFoundry creates

- **A.** Nothing, ever. Always map (D2) onto what exists.
- **B.** In a project SaaSFoundry provisions (team-managed): its own `sf-*` issue types and the five-status workflow; one Jira project is one board. _(developer's leaning)_
- **C.** The same in a company-managed project, with schemes.

**Recommended: B, amended by what REST allows.**

What can be provisioned:

- **The project:** `POST /rest/api/3/project` needs _Administer Jira_. With a non-admin token the developer creates the team-managed Kanban space in the UI, and `sf` takes over from there.
- **The five statuses and the global-transition workflow:** project-scoped. `POST /rest/api/3/statuses` with `scope.type = PROJECT` and `POST /rest/api/3/workflows/create` both accept _Administer
  projects_ for project-scoped objects. How a project-scoped workflow attaches to a team-managed space's work types is **[proof]**.
- **The types:** REST cannot create team-managed types, and no REST path creates a type at the Epic level (3.4). **Use the native types (Epic, Story, Task, Bug, Subtask) mapped to the logical `sf-*`
  types.** The `sf-` prefix existed on GitHub to avoid organisation-wide collisions and GitHub's reserved "Issue" name. A dedicated Jira project has neither problem. If the developer wants the `sf-*`
  names visible, it is a documented UI rename step that `verify` checks (whether the Epic type can be renamed is **[proof]**).

After provisioning, the project goes through the same `verify` as D2. One Jira project = one SaaSFoundry board: agreed. The adapter ignores boards beyond the column warning.

Why not C: shared schemes need a Jira admin and affect other projects.

### D4. The Epic level

| Project kind    | Plan                                      | Can a type named `sf-epic` sit at the Epic level?                                                                                                                                                                        |
| --------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Team-managed    | all (Free, Standard, Premium, Enterprise) | **No new type.** Custom parent types are refused ("You can't create custom 'parent' … work types"), and "you must use the suggested Epic work type". Renaming the suggested Epic type: undocumented **[proof]**.         |
| Company-managed | Free, Standard                            | **No.** Adding types to the Epic level is Premium/Enterprise only. Renaming the global Epic type, or renaming the Epic _level_: the level rename is documented, the type rename is **[proof]**, and either is site-wide. |
| Company-managed | Premium, Enterprise                       | **Yes**: create a standard `sf-epic` type (REST, level 0) and add it to the Epic level (UI, site-wide, irreversible, breaks existing parent links when levels move).                                                     |

**Recommended: a logical `sf-epic`**, resolved through the mapping to the project's level 1 type and verified by `hierarchyLevel == 1`, on every plan and both kinds. `get-issue-type` returns the
logical name, so `wf:445,701,735,1251` are unchanged.

Also note: `create-subtask --type epic` (an Epic under an Epic) has no Jira equivalent below a Premium custom level. `sf srs spawn` only creates top-level version Epics (`spawn.ts:636`), so the
adapter can refuse `--type epic` with a parent (exit 2) without breaking the spawner.

### D5. The connection

- **A.** `sf-tool-jira` skill plus `jira-cli.sh` in bash, `curl` and `jq`, with the same command names and output contract as `github-projects-cli.sh`. _(developer's leaning)_
- **B.** A TypeScript adapter inside the `sf` CLI, with `jira-cli.sh` as a thin dispatcher.
- **C.** The Atlassian MCP server.
- **D.** `acli`.

**Recommended: A, with the ADF conversion as the one place where B is weighed.**

Why A:

- It matches the GitHub adapter ("kept inline, no TS dependency, so the CLI stays pure-bash", `gh-p:617-618`).
- It is testable with the same stubbed-binary Jest specs (`src/__tests__/unit/skill/*`).
- It runs in projects without the `sf` CLI on the PATH.

Markdown↔ADF in `jq` is feasible for the subset in 3.6. If it proves fragile in phase 2, move only the converter into the `sf` CLI (`saasfoundryai adf to|from`), resolved the way
`record_status_event` resolves the CLI (`wf:224-241`). C and D are rejected (3.12).

Credentials:

- **Storage.** The manifest stores the project key, the mapping and the **account name** (`skillsAccounts.jira`, already read by the current template). The **site, email and token** stay out of the
  repository. They are resolved in this order:

  1. the OS keychain (macOS `security find-generic-password -s saasfoundry-jira -a <account>`, Linux `secret-tool lookup`)
  2. the per-account credentials file that `sf tools add` already writes, **parsed as `KEY=VALUE`, never `source`d**, refused unless its mode is 0600
  3. a git-ignored `.env` at the project root

  Keeping the site with the token also keeps client hostnames out of repositories.

- **Never printed.** The token never appears on stderr or stdout, in `set -x` traces, or in `argv`. Pass it to `curl` through `-K -` (a config on stdin) or a temporary 0600 netrc file, never
  `-u user:token` on the command line, where `ps` shows it.
- **Token kinds.** Accept a scoped token (gateway URL, cloud id cached in the credentials entry) and a classic token.
- **Expiry.** A 401 is reported as "token expired or lacks scope X". Following AGENTS.md ("an unreachable tool"), the agent stops and asks the developer, and never works around it.

### D6. The ticket key format

- **A.** Keep `#<n>` by using the issue number alone (`PROJ-123` → `123`). This is ambiguous across projects, invisible to GitHub for Jira, and `#123` autolinks to the GitHub issue or PR 123.
- **B.** The full key everywhere: branch `feature/PROJ-123-{description}`, commit `feat(PROJ-123): …`, PR title `[PROJ-123] …`, PR body `Resolves PROJ-123`.
- **C.** A hash-prefixed key: `feat(#PROJ-123): …`, `Resolves #PROJ-123`.

**Recommended: B.**

Why: it is the form GitHub for Jira reads, it avoids GitHub's `#n` autolink, and it keeps `#` out of commit messages (the Smart Commit command prefix).

Implementation (input to the SRS):

- **One ticket grammar**, read from the manifest: an additive `workflow.ticketKey`, for example `{"style":"jira","projectKey":"PROJ"}`, with GitHub's `#n` as the default. It yields three things from
  one source:
  - the bare regex (`[1-9][0-9]*` or `PROJ-[1-9][0-9]*`)
  - the capture regex
  - the reference form (`#123` or `PROJ-123`)
- **Every literal in 3.7 reads it.**
  - Shell: `DELIVERY_BRANCH_JQ_DEFS`, `PR_RESOLVES_JQ_DEFS`, `RELEASE_TIE_JQ_DEFS`, `sync_pr_merge`, `release_branch_tickets`, the argument checks.
  - TS: `spawn.ts`, the delegation ledger (ticket becomes a `string`), `agents --ticket`.
  - Scaffolds: the commitlint configurations (`headerPattern` and the `ticket-reference` rule) are generated from it instead of hardcoding `#(\d+)`.
- **`commitFormat.pattern`** for a Jira project becomes `<type>(<ticket>): <description>`. The existing field keeps its meaning, so a numbered migration is only needed if the default of existing
  manifests changes (migration framework playbook).
- **One project key per repository.** A repository fed by two Jira projects is out of scope for v1.
- The `sf workflow` key validation becomes `^[A-Z][A-Z0-9_]+$`.

---

## 5. Open risks

1. **Team-managed provisioning through REST is partly undocumented.** Attaching a project-scoped workflow to a team-managed space's work types, renaming the Epic type, and creating team-managed types
   all need phase 2. If any fails, D3 degrades to "the developer follows a UI checklist, then `verify`".
2. **Resolution on Done.** If a team-managed or SaaSFoundry workflow reaches Done without a resolution, Jira reports the issue as "unresolved" (version progress, `resolution = Unresolved` filters).
   The adapter must count by status category, and the provisioned workflow should set the resolution.
3. **Moves outside the guards** (UI, automation, Smart Commits, the GitHub for Jira transition rules). They are detected by the drift check, not prevented. The same is true of GitHub Projects today.
4. **D6 is a cross-cutting refactor** (shell, TS, scaffolds, commitlint, ledger). It is the largest work item of the adapter and touches GitHub projects too. Its regression risk on the GitHub path
   needs the existing guard specs to run against both grammars.
5. **ADF fidelity.** Bodies written by agents in Markdown may lose tables and nested structures. Test reports are the longest bodies.
6. **Search consistency.** `/search/jql` is eventually consistent and returns no total. A child created seconds before `list-incomplete-children` may be missed, so the children guard's fail-closed
   promise depends on the union with `fields.subtasks` and on retries **[proof]**.
7. **Scoped tokens.** A community thread reports 401s with correct granular scopes. If it reproduces, v1 ships with classic tokens and the least-privilege story becomes "a dedicated user with
   project-only permissions".
8. **Rate limits for token traffic** are not stated for basic-auth clients. A large `spawn` is the exposure.
9. **The PR commands leave the board contract.** Moving `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate` and their tests out of `github-projects-cli.sh` is a refactor of the GitHub adapter. It is
   a prerequisite of the Jira adapter, not part of it.
10. **The GitHub Actions sync needs Jira secrets** in the repository. The repository admin must store them, and a fork PR never sees them.

---

## 6. Phase 2: proof plan on the sandbox site

Preconditions:

- A Jira Cloud site **owned by the developer**, never a client's. Ignore any starter project already on it.
- The developer creates the token and stores it outside the repository.
- No site host, account, email or token is written in the repository, the ticket or the pull request. The proof report quotes HTTP status codes, response _shapes_ and error messages with identifiers
  replaced by `<site>`, `<id>`, `<account>`.

Calls are written for `curl` with the credentials in a 0600 config file passed by `-K`. `$BASE` is `https://<site>/rest/api/3` (classic token) or
`https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3` (scoped token). The agile board API is under `.../rest/agile/1.0`. Each step names its expected outcome. A different outcome is a finding.

### 6.1 Token

Two variants, to answer risk 7. Run the whole plan with variant 1, then rerun the runtime steps (6.6 to 6.11) with variant 2.

1. **A scoped API token** of the developer's account, 30-day expiry. Scopes:

   - _Runtime (what the adapter needs):_ `read:jira-work`, `write:jira-work`, `read:jira-user` (for `myself`), `manage:jira-project` (versions, the releases feature, project properties).
   - _Setup only (this proof and D3 provisioning):_ `manage:jira-configuration` (create a project, statuses, workflows, issue types, schemes), `read:board-scope:jira-software` (board configuration).

   Revoke it after the proof.

2. **A classic API token**, for the comparison.

The scopes are taken from the REST v3 OpenAPI document (`x-atlassian-oauth2-scopes`, state "Current"):

| Operation                                                                                 | Classic scope               |
| ----------------------------------------------------------------------------------------- | --------------------------- |
| `POST /issue`, `PUT /issue`, `POST …/transitions`, `POST …/comment`, `PUT …/properties/*` | `write:jira-work`           |
| `GET /issue`, `GET …/transitions`, `POST /search/jql`, `GET /project/*/versions`          | `read:jira-work`            |
| `POST /version`                                                                           | `manage:jira-project`       |
| `POST /project`, `POST /statuses`, `POST /workflows/create`, `POST /issuetype`            | `manage:jira-configuration` |
| `GET /myself`                                                                             | `read:jira-user`            |

The token also needs the project permissions behind them: _Browse projects_, _Create issues_, _Edit issues_, _Transition issues_, _Add comments_, _Administer projects_ (versions), and _Administer
Jira_ for project creation and global types.

### 6.2 Preflight

```
GET  https://<site>/_edge/tenant_info                      → cloudId (scoped token only)
GET  $BASE/myself                                          → 200, accountId
GET  $BASE/serverInfo                                      → deploymentType "Cloud"
```

### 6.3 Two projects (ignore any starter project)

```
POST $BASE/project
{"key":"SFTM","name":"SF proof team-managed","projectTypeKey":"software",
 "projectTemplateKey":"com.pyxis.greenhopper.jira:gh-simplified-agility-kanban","leadAccountId":"<accountId>"}
POST $BASE/project
{"key":"SFCM","name":"SF proof company-managed","projectTypeKey":"software",
 "projectTemplateKey":"com.pyxis.greenhopper.jira:gh-simplified-kanban-classic","leadAccountId":"<accountId>"}
GET  $BASE/project/SFTM          → expect "style":"next-gen"   (team-managed)
GET  $BASE/project/SFCM          → expect "style":"classic"    (company-managed)
```

Finding to record: whether `POST /project` with only `manage:jira-configuration` and site-admin rights succeeds, and the exact error without _Administer Jira_.

### 6.4 Hierarchy and types (D4)

```
GET  $BASE/project/<SFTM id>/hierarchy                     → levels 1 / 0 / -1 and their types
GET  $BASE/issuetype/project?projectId=<id>                (both projects) → name, hierarchyLevel
```

Then three attempts:

```
# Attempt (company-managed, global): create a base type and a scheme
POST $BASE/issuetype {"name":"sf-story","description":"proof","hierarchyLevel":0}
POST $BASE/issuetype {"name":"sf-epic","description":"proof","hierarchyLevel":1}     → expect 400 (only -1/0)
POST $BASE/issuetypescheme {"name":"SF proof scheme","issueTypeIds":[…Epic,sf-story,Subtask…],"defaultIssueTypeId":…}
PUT  $BASE/issuetypescheme/project {"issueTypeSchemeId":"<id>","projectId":"<SFCM id>"}

# Attempt: rename the Epic type (company-managed, site-wide; sandbox only)
PUT  $BASE/issuetype/<epicTypeId> {"name":"sf-epic"}                                → record 200 or the refusal; rename back

# Attempt: team-managed type through REST (expected impossible: no scope on IssueTypeCreateBean)
```

Then in the UI of SFTM: create a work type `sf-story`, try to rename the suggested Epic to `sf-epic`, and record both outcomes.

### 6.5 Statuses and workflow (D3, D1)

```
GET  $BASE/project/SFTM/statuses                           → per-type statuses and ids
GET  $BASE/workflows/search?projectId=<SFTM id>             (or the documented query parameters) → the workflow(s)
POST $BASE/statuses
{"scope":{"type":"PROJECT","project":{"id":"<SFTM id>"}},
 "statuses":[{"name":"AI testing","statusCategory":"IN_PROGRESS","description":"SaaSFoundry"},
             {"name":"In review","statusCategory":"IN_PROGRESS","description":"SaaSFoundry"}]}
POST $BASE/workflows/update/validation   then   POST $BASE/workflows/update
     add the five statuses, each with a GLOBAL transition ("any status" → it), initial = Backlog
```

For SFCM, run `POST $BASE/workflows/create/validation`, then `POST $BASE/workflows/create` with `scope.type = GLOBAL` and the same five statuses and global transitions. Then
`POST $BASE/workflowscheme {"name":…,"defaultWorkflow":…}` and `PUT $BASE/workflowscheme/project {"projectId":"<SFCM id>","workflowSchemeId":"<id>"}` while the project is still empty.

Record:

- the exact payload that validated
- whether team-managed accepted a project-scoped update
- whether a resolution can be set on the Done transition
- the board columns afterwards:

```
GET  …/rest/agile/1.0/board?projectKeyOrId=SFTM   →   GET …/rest/agile/1.0/board/<id>/configuration
```

### 6.6 Release (Fix version)

```
GET  $BASE/project/SFTM/features                           → is the releases feature on? if off:
PUT  $BASE/project/SFTM/features/<releasesFeatureKey> {"state":"ENABLED"}
POST $BASE/version {"projectId":"<id>","name":"v0.0.1-proof","releaseDate":"<YYYY-MM-DD>","description":"proof"}
POST $BASE/version {…same name…}                           → expect 400 duplicate (milestone create exit 2)
PUT  $BASE/project/SFTM/properties/sf.milestones {"<versionId>":["<srs-page-placeholder>"]}   (associate)
```

### 6.7 Tickets: create, parent, labels, version, ADF

```
POST $BASE/issue {"fields":{"project":{"key":"SFTM"},"issuetype":{"id":"<level 1>"},"summary":"Proof epic",
     "description":{"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":"Epic body"}]}]}}}
POST $BASE/issue {"fields":{"project":{"key":"SFTM"},"issuetype":{"id":"<Story>"},"summary":"Proof story",
     "parent":{"key":"<EPIC>"},"fixVersions":[{"id":"<versionId>"}],
     "labels":["complexity:low","nature:internal","ui"],"description":<ADF with heading, bulletList, codeBlock, link>}}
POST $BASE/issue {… "labels":["complexity: low"] …}         → expect 400 (space in a label): evidence for 3.9
POST $BASE/issue {… "issuetype":{"id":"<Subtask>"},"parent":{"key":"<STORY>"},"fixVersions":[{"id":"<versionId>"}] …}
POST $BASE/issue {… "issuetype":{"id":"<Story>"},"parent":{"key":"<STORY>"} …}       → expect 400 (Story under Story)
PUT  $BASE/issue/<ORPHAN> {"fields":{"parent":{"key":"<EPIC>"}}}                     (link-subtask)
PUT  $BASE/issue/<ORPHAN> {"fields":{"parent":null}}                                (unlink-subtask)
PUT  $BASE/issue/<STORY> {"update":{"labels":[{"remove":"complexity:low"},{"add":"complexity:medium"}]}}
PUT  $BASE/issue/<STORY>/properties/sf {"type":"story","frIds":["FR-PROOF-001"]}
GET  $BASE/issue/<STORY>?fields=status,labels,issuetype,parent,fixVersions,resolution,subtasks   (snapshot)
```

Repeat in SFCM.

### 6.8 Walk the five statuses by transitions

For each target in `In progress`, `AI testing`, `In review`, `Done`:

```
GET  $BASE/issue/<STORY>/transitions?expand=transitions.fields   → pick the transition whose to.id is the target
POST $BASE/issue/<STORY>/transitions {"transition":{"id":"<id>"}}  → expect 204
GET  $BASE/issue/<STORY>?fields=status,resolution                → status = target; resolution after Done = ?
PUT  $BASE/issue/<STORY>/properties/sf.workflow {"status":"<target>","at":"<iso>","by":"workflow-cli"}
```

Then:

- **Backward moves:** In review → AI testing, AI testing → In progress, any → Backlog. Record the outcome of each.
- **Jira does not guard:** Backlog → Done directly must succeed with global transitions. The CLI is the only gate.
- **A transition that is not available:** POST a stale transition id and record the error body (the error mapping of `update-status`).
- **Drift check:** move the story in the UI, then compare the status with the `sf.workflow` property.

### 6.9 Comments and the UI record

```
POST $BASE/issue/<STORY>/comment {"body":<ADF: heading, paragraph, bulletList, codeBlock language bash, link mark>}
GET  $BASE/issue/<STORY>/comment                           → body round-trips as ADF
PUT  $BASE/issue/<STORY>/properties/sf.ui-validation {"kind":"mockup","mockup":"<link>","approvedBy":"<name>","date":"<date>"}
GET  $BASE/issue/<STORY>/properties/sf.ui-validation       → 200;   GET on an issue without it → 404
```

### 6.10 Searches the guards depend on

```
POST $BASE/search/jql {"jql":"parent = <EPIC> AND statusCategory != Done","fields":["summary","status"],"maxResults":100}
     → immediately after creating a child, then again after 5 s and 30 s (consistency, risk 6)
POST $BASE/search/jql {"jql":"fixVersion = <versionId> AND statusCategory = Done","fields":["key"]}
POST $BASE/search/jql {"jql":"project = SFTM AND text ~ \"\\\"FR-PROOF-001\\\"\""}     (inspect-srs-tickets)
POST $BASE/search/jql {"jql":"issue.property[sf].frIds = \"FR-PROOF-001\""}            (expected to need an index: record)
GET  $BASE/search?jql=project=SFTM                         → record whether the deprecated endpoint still answers
GET  $BASE/version/<versionId>/relatedIssueCounts ; GET $BASE/version/<versionId>/unresolvedIssueCount
```

### 6.11 Limits and headers

- Record every `RateLimit*`, `X-RateLimit*` and `Retry-After` header seen.
- Run one `POST $BASE/issue/bulk` with 20 issues, and record the time and the headers.

### 6.12 Clean-up

```
DELETE $BASE/project/SFTM?enableUndo=true ; DELETE $BASE/project/SFCM?enableUndo=true
```

Revert the Epic type rename and delete the proof types and schemes. Revoke the token.

### 6.13 Report to post on #1402

For every step: the call (with placeholders), the HTTP status and the observed shape or error, and the effect on the decision it tests (each **[proof]** marker above). Identifiers are replaced by
placeholders: no site, account, email or token.

---

## 7. Sources

- Jira Cloud REST v3 OpenAPI document (operations, permissions, OAuth scopes, `IssueTypeCreateBean`, project templates): `https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json`
- Issue search (the `/search` deprecation, `/search/jql`): `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/`
- Rate limiting: `https://developer.atlassian.com/cloud/jira/platform/rate-limiting/`
- Epic Link and Parent Link deprecation: `https://community.developer.atlassian.com/t/deprecation-of-the-epic-link-parent-link-and-other-related-fields-in-rest-apis-and-webhooks/54048`
- Configure the work type hierarchy: `https://support.atlassian.com/jira-cloud-administration/docs/configure-the-issue-type-hierarchy/`
- Set up work types in team-managed spaces: `https://support.atlassian.com/jira-software-cloud/docs/set-up-issue-types-in-team-managed-projects/`
- Manage API tokens (scoped tokens, expiry): `https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/`
- OAuth 2.0 (3LO): `https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/`
- Reference work items in development work, Smart Commits, the GitHub for Jira app: `https://support.atlassian.com/jira-software-cloud/docs/reference-issues-in-your-development-work/`,
  `https://support.atlassian.com/jira-software-cloud/docs/process-issues-with-smart-commits/`, `https://support.atlassian.com/jira-cloud-administration/docs/use-the-github-for-jira-app/`
- Rovo MCP server: `https://developer.atlassian.com/cloud/rovo-mcp/guides/getting-started/`, `https://developer.atlassian.com/cloud/rovo-mcp/guides/supported-tools/`
- Atlassian CLI: `https://developer.atlassian.com/cloud/acli/guides/how-to-get-started/`

---

## 8. Phase 2: results on the sandbox site (2026-12-10)

Run on a throwaway Jira Cloud site of the developer (Free plan, the account is site admin, user locale `fr_FR`). Two projects were created for the proof and permanently deleted afterwards; the starter
project the signup created was not touched. Calls were made with `curl -K -` (credentials on stdin, never on the command line) through a small helper, and every body was read with `jq`. Identifiers
are replaced by placeholders: no site, account, email, cloud id or token appears here.

Section 8.3 adds the afternoon follow-up of the same day (the same sandbox, the same tokens). Where 8.3 contradicts 8.1 or 8.2, 8.3 wins.

Tokens:

- **Variant 1, scoped token** (7-day expiry): classic scopes `read:jira-work`, `write:jira-work`, `read:jira-user`, `manage:jira-project`, `manage:jira-configuration`, plus the granular
  `read:board-scope:jira-software`. Base `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3`. Every step of 6.2 to 6.12 ran with it, except the board API.
- **Variant 2, classic token** (7-day expiry), base `https://<site>/rest/api/3`: preflight, the board API and one transition.

### 8.1 Results, step by step

| Step | Call                                                                                                                                                                                                      | Result                                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6.2  | `GET https://<site>/_edge/tenant_info` (no auth)                                                                                                                                                          | 200 `{"cloudId"}`                                                                                                                                                                                         |
| 6.2  | `GET /myself`, `GET /serverInfo`                                                                                                                                                                          | 200 `accountId`; 200 `deploymentType: "Cloud"`. Both tokens.                                                                                                                                              |
| 6.3  | `POST /project` with `gh-simplified-agility-kanban`, then with `gh-simplified-kanban-classic`                                                                                                             | 201 `{id,key}` twice. `style` reads `next-gen` (team-managed) and `classic` (company-managed). `manage:jira-configuration` is enough.                                                                     |
| 6.4  | `GET /project/<id>/hierarchy` (team-managed)                                                                                                                                                              | 200: level 1 Epic, level 0 Task/Story/Bug/Feature, level -1 Subtask. Every type has `scope.type: PROJECT`.                                                                                                |
| 6.4  | `POST /issuetype {"hierarchyLevel":1}`                                                                                                                                                                    | **400** "level 1 is not valid, supported values -1, 0". No custom type at the Epic level through REST.                                                                                                    |
| 6.4  | `POST /issuetype {"name":"sf-story","hierarchyLevel":0}`                                                                                                                                                  | 201, a **global** type.                                                                                                                                                                                   |
| 6.4  | `POST /issuetypescheme`, then `PUT /issuetypescheme/project` on the empty company-managed project                                                                                                         | 201, then 204.                                                                                                                                                                                            |
| 6.4  | `PUT /issuetype/<global Epic> {"name":"sf-epic"}`                                                                                                                                                         | **200**: the global Epic type is renamed (site-wide, Free plan), `untranslatedName` follows. Renamed back afterwards.                                                                                     |
| 6.4  | `PUT /issuetype/<team-managed Epic> {"name":…}`                                                                                                                                                           | **400** "cannot update, no global issue type": team-managed types are not editable through REST.                                                                                                          |
| 6.4  | `POST /issuetype` with `"scope":{"type":"PROJECT","project":{…}}`                                                                                                                                         | 201, but the scope is **ignored**: a global type is created. There is no REST path to a team-managed type.                                                                                                |
| 6.5  | `GET /workflows/search?expand=values.transitions`                                                                                                                                                         | Both template workflows already use **GLOBAL transitions only** (one per status, from any status). The team-managed one is `scope PROJECT`.                                                               |
| 6.5  | `POST /statuses` with `scope PROJECT` (team-managed)                                                                                                                                                      | 200.                                                                                                                                                                                                      |
| 6.5  | `POST /workflows/update/validation`, then `POST /workflows/update` (team-managed)                                                                                                                         | The validation endpoint needs `{"payload":…,"validationOptions":{"levels":["ERROR","WARNING"]}}` (a bare payload is 400). Then 200, version 0 → 1. **A team-managed workflow is updatable through REST.** |
| 6.5  | `POST /statuses` (GLOBAL), `POST /workflows/create` (GLOBAL, five statuses, GLOBAL transitions, a `system:update-field` resolution action on Done), `POST /workflowscheme`, `PUT /workflowscheme/project` | 200, 200, 201, 204. The company-managed project then shows the five statuses on every type.                                                                                                               |
| 6.5  | `GET /rest/agile/1.0/board?projectKeyOrId=…`                                                                                                                                                              | Scoped token: **401 "scope does not match"**. Classic token: 200.                                                                                                                                         |
| 6.5  | `GET /rest/agile/1.0/board/<id>/configuration` (classic token)                                                                                                                                            | 200. The new status got its own column automatically, but **after Done**: To Do, In Progress, In Review, Done, AI testing.                                                                                |
| 6.6  | `GET /project/<P>/features`                                                                                                                                                                               | `jsw.agility.releases` is `DISABLED` on a new team-managed project.                                                                                                                                       |
| 6.6  | `POST /version` with the releases feature disabled                                                                                                                                                        | 201: a version is created anyway, and `fixVersions` is settable on issues.                                                                                                                                |
| 6.6  | `POST /version` with a name that exists                                                                                                                                                                   | 400 `errors.name` ("a version with this name already exists in this project").                                                                                                                            |
| 6.6  | `PUT /project/<P>/properties/sf.milestones`                                                                                                                                                               | 201.                                                                                                                                                                                                      |
| 6.7  | `POST /issue` Epic, then Story with `parent`, `fixVersions`, three labels and an ADF description (heading, bullet list, link, code block)                                                                 | 201 twice.                                                                                                                                                                                                |
| 6.7  | `POST /issue` with the label `complexity: low`                                                                                                                                                            | **400** `errors.labels` "a label cannot contain spaces".                                                                                                                                                  |
| 6.7  | `POST /issue` Subtask with `parent` (the Story) and `fixVersions`                                                                                                                                         | 201: a sub-task takes a Fix version.                                                                                                                                                                      |
| 6.7  | `POST /issue` Story with `parent` = a Story                                                                                                                                                               | 400 `errors.parent` "Please select a valid parent issue."                                                                                                                                                 |
| 6.7  | `PUT /issue/<task> {"fields":{"parent":{"key":"<epic>"}}}`, then `{"parent":null}`                                                                                                                        | 204, 204: link and unlink by a field edit at level 0.                                                                                                                                                     |
| 6.7  | `PUT /issue/<task> {"fields":{"parent":{"key":"<story>"}}}`                                                                                                                                               | 400 `errors.pid`, with a misleading message ("must be created in the same project as the parent"): a level 0 issue cannot become a sub-task by edit.                                                      |
| 6.7  | `PUT /issue/<K> {"update":{"labels":[{"remove":…},{"add":…}]}}`                                                                                                                                           | 204, atomic.                                                                                                                                                                                              |
| 6.7  | `PUT /issue/<K>/properties/sf`                                                                                                                                                                            | 201.                                                                                                                                                                                                      |
| 6.8  | `GET …/transitions?expand=transitions.fields`                                                                                                                                                             | 200. Every transition is `isGlobal: true`, `hasScreen: false`, `fields: {}`, and the list includes the transition to the current status.                                                                  |
| 6.8  | `POST …/transitions` In progress → AI testing → In review → Done                                                                                                                                          | 204 each, read back equal. Both project kinds.                                                                                                                                                            |
| 6.8  | Resolution on Done                                                                                                                                                                                        | Team-managed: set to Done **automatically**. Company-managed: set by the `system:update-field` action of the provisioned workflow.                                                                        |
| 6.8  | Backward moves, Done → In review → AI testing → In progress → Backlog                                                                                                                                     | 204 each. Team-managed **clears** the resolution on leaving Done. Company-managed **keeps** it: the reopened issue is missing from `resolution = Unresolved`.                                             |
| 6.8  | Backlog → Done directly; Done → Done                                                                                                                                                                      | 204 both: Jira does not guard, and a transition to the current status is accepted.                                                                                                                        |
| 6.8  | `POST …/transitions {"transition":{"id":"999"}}`                                                                                                                                                          | 400 `errorMessages` "Transition id '999' is not valid for this issue."                                                                                                                                    |
| 6.8  | Drift: `PUT …/properties/sf.workflow`, a transition outside the helper, then `GET /issue/<K>?fields=status&properties=sf.workflow`                                                                        | One call returns both the status and the property: the drift check costs one read. The outside move was made through REST, not the UI.                                                                    |
| 6.9  | `POST /issue/<K>/comment` (ADF: heading, strong, bullet list, link, code block `bash`), then `GET`                                                                                                        | 201, and the body round-trips **unchanged**. Both project kinds.                                                                                                                                          |
| 6.9  | `PUT …/properties/sf.ui-validation`, `GET` it, `GET` it on an issue without it                                                                                                                            | 201, 200 `{key,value}`, 404.                                                                                                                                                                              |
| 6.10 | `POST /search/jql "parent = <epic> AND statusCategory != Done"` at once, after 5 s and 30 s after creating a child                                                                                        | The new child is in all three answers. `isLast: true`, no total.                                                                                                                                          |
| 6.10 | `POST /search/jql "project = <P> AND text ~ \"\\\"FR-PROOF-001\\\"\""`                                                                                                                                    | 200, finds the story (the id was in its ADF description).                                                                                                                                                 |
| 6.10 | `POST /search/jql "issue.property[sf].frIds = \"FR-PROOF-001\""`                                                                                                                                          | **200 with no issue, and no error**: the property is not indexed without an app descriptor, and nothing says so.                                                                                          |
| 6.10 | `GET /search?jql=…`                                                                                                                                                                                       | **410 Gone**, "migrate to /rest/api/3/search/jql".                                                                                                                                                        |
| 6.10 | `GET /version/<id>/relatedIssueCounts`, `…/unresolvedIssueCount`                                                                                                                                          | 200 `issuesFixedCount`; 200 `issuesUnresolvedCount`, `issuesCount`.                                                                                                                                       |
| 6.11 | Headers of a transition and of a bulk create                                                                                                                                                              | `ratelimit-policy: "jira-burst-based";q=100;w=1`, `ratelimit: …;r=98;t=1`, `x-ratelimit-limit: 100`, `x-ratelimit-remaining`. No `Retry-After` seen.                                                      |
| 6.11 | `POST /issue/bulk` with 20 issues                                                                                                                                                                         | 201, 20 created, no error, about 10 s.                                                                                                                                                                    |
| 6.12 | `DELETE /project/<P>?enableUndo=true`                                                                                                                                                                     | 204, but a project in the trash **still holds its schemes**: deleting its workflow scheme, issue type scheme or a type it uses is refused (400, 404).                                                     |
| 6.12 | `DELETE /project/<id>?enableUndo=false`, then the schemes, the workflows, the types and the global statuses                                                                                               | 204 each. `POST /project/<key>/restore` brings a trashed project back (200).                                                                                                                              |

Not run: the UI steps of 6.4 (creating a work type and renaming the suggested Epic in a team-managed space's settings), and the move of an issue in the UI for the drift check (made through REST).

### 8.2 What the results change

- **Localization.** Type, status and transition names come back in the **user's locale** (`Tâche`, `Terminé(e)`, `Revue en cours`), even for a status SaaSFoundry created as `In review`. So do the
  error messages. The adapter maps and compares by **id** only, reads `untranslatedName` when it needs a name, and never parses `errorMessages`: it maps an error from the HTTP status and the `errors`
  keys. D2's `verify` checks ids.
- **D1 holds as written.** Template workflows are already open (GLOBAL transitions only, no screens, no conditions), and Jira accepts Backlog → Done. Transitions are picked by `to.id`. The CLI is the
  only gate, and the drift check is one read (`?properties=sf.workflow`).
- **D3 in a team-managed project.** The five statuses can be provisioned through REST: `POST /statuses` scoped to the project, then `/workflows/update` (validation needs the `payload` wrapper, and an
  update that omits a status description clears it). Types cannot: Jira's own Epic, Story, Task, Bug and Subtask stay, mapped to the `sf-*` types, which is the accepted D3. No UI step remains (8.3):
  the column order is written through the GreenHopper API, and the releases feature is turned on with `PUT /project/<P>/features/jsw.agility.releases {"state":"ENABLED"}`. `verify` checks both.
- **D3/D2 in a company-managed project.** Everything is provisionable through REST (statuses, workflow, schemes, types). The provisioned workflow must **clear the resolution on every non-Done
  transition**, or reopened issues stay resolved (risk 2). The adapter counts by `statusCategory`, never by `resolution`.
- **D4 holds.** No custom type at level 1 through REST; `sf-epic` stays logical, mapped to the type at the Epic level. Renaming the company-managed Epic type works but is site-wide: SaaSFoundry never
  does it in a team's Jira (D2).
- **Labels.** `complexity: low` is refused: the Jira adapter writes `complexity:low` and `nature:internal`, and the label set of the GitHub path is normalized to the same form, or mapped.
- **Parents.** Level 0 under an Epic is a field edit (`link-subtask`/`unlink-subtask` work). A Story under a Story, or a level 0 issue turned into a sub-task, is refused: `link-subtask` refuses those
  with its own message, since Jira's message is misleading.
- **Search.** `/search/jql` only; `/search` is gone (410). Read-after-write was immediate in this sandbox, but the union with `fields.subtasks` stays (risk 6 is not disproved by one site). Property
  search returns nothing without an app descriptor, **silently**: `inspect-srs-tickets` relies on `text ~` with the quoted FR id, plus the local ADF scan, and never on `issue.property[…]` in JQL.
- **Scoped tokens (risk 7).** REST v3 works with classic scopes on a scoped token. The agile API does not: it answered 401 "scope does not match" with `read:board-scope:jira-software`, where a classic
  token answers. The runtime of the adapter needs no board API (statuses, transitions and searches are REST v3), so v1 keeps the scoped token; `verify` reads the board columns only with a token that
  can. The granular scope set the agile API needs is left to the SRS.
- **Rate limits (risk 8).** Token traffic gets a burst policy of 100 requests a second, in `ratelimit*` and `x-ratelimit-*` headers. A bulk create of 20 issues is one call. `spawn` uses `/issue/bulk`
  and backs off on 429 and `Retry-After`.
- **Output hygiene.** Responses carry the account's email (`/myself`, comment authors): `jira-cli.sh` never prints raw bodies, only the fields its command promises.
- **Teardown.** A project in the trash keeps its schemes for the trash period. Any teardown (tests, a failed setup) deletes with `enableUndo=false`, then the schemes, workflows, statuses and types.

The sandbox is not back to its starting state (8.3): two demo projects, one per preset, remain for the developer's walkthrough and are deleted after the review. The Epic type has its original name.
Both tokens expire on 2026-12-17; the developer revokes them.

### 8.3 Follow-up on the sandbox (2026-12-10, afternoon)

Same sandbox and tokens as 8.1, with the scoped token unless "classic token" is stated. The team-managed template `gh-simplified-agility-kanban` was used for two demo projects, one per preset: Solo (5
statuses) and team (7 statuses, with Ready and Human testing). Both ended with one board column per status, in the order of the preset.

| Step | Call                                                                                                                                                                                                                                                                         | Result                                                                                                                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A.1  | Template statuses                                                                                                                                                                                                                                                            | `To Do` and `In Review` are project-scoped; `In Progress` and `Done` are **global**. Renaming a global status renames it on the whole site, so the setup never touches them.                                               |
| A.2  | `PUT /statuses`: project-scoped `To Do` → `Backlog`                                                                                                                                                                                                                          | 204.                                                                                                                                                                                                                       |
| A.3  | `POST /statuses`, scope `PROJECT`, for each missing status, with the preset's English description (230 to 430 characters, from `WORKFLOW_PRESETS` in `src/prompts/workflow.prompts.ts`)                                                                                      | 200. A name already used in the same project, compared without case, is refused: 400 "status name already used". The template's `In Review` had to be renamed out of the way before `In review` was created.               |
| A.4  | `POST /workflows/update` replacing the template statuses, without `statusMappings`                                                                                                                                                                                           | 400 "some projects are missing from the status mappings, expected project ids <P>".                                                                                                                                        |
| A.5  | Same, with `statusMappings` and `statusMigrations: []`                                                                                                                                                                                                                       | 400 "must not be empty".                                                                                                                                                                                                   |
| A.6  | Same, with the migrations but the removed statuses absent from the request's top-level `statuses`                                                                                                                                                                            | 400 "status <id> is not in the source workflow".                                                                                                                                                                           |
| A.7  | Same, with the removed statuses also listed in the top-level `statuses`, and one `statusMappings` entry per issue type (`issueTypeId`, `projectId`, `statusMigrations` old → new)                                                                                            | 200. Issues in a removed status are migrated: on the Solo demo, six existing issues kept their columns (In Progress → the new In progress, Done → the new Done).                                                           |
| A.8  | `DELETE /statuses?id=<id>` on a removed status still attached to the workflow                                                                                                                                                                                                | 204; the workflow drops it. A removed project-scoped status can stay attached after the update.                                                                                                                            |
| A.9  | Transitions: one GLOBAL transition per status, plus the INITIAL one to Backlog, each with a `description`                                                                                                                                                                    | Accepted and shown in the workflow editor, each with its exit condition (for example "Test report posted, draft PR open, local CI green on its head", "The developer merged the PR into the target branch").               |
| A.10 | `GET /rest/agile/1.0/board/<id>/configuration` after A.7 (classic token)                                                                                                                                                                                                     | The board still lists the old four columns; the new statuses are unmapped. The public agile API only reads the configuration.                                                                                              |
| A.11 | `GET /rest/greenhopper/1.0/rapidviewconfig/editmodel.json?rapidViewId=<board>` (classic token, private API used by Jira's own UI)                                                                                                                                            | 200, `canEdit: true`, the columns with their ids, and the unmapped statuses.                                                                                                                                               |
| A.12 | `PUT /rest/greenhopper/1.0/rapidviewconfig/columns` (classic token), body `{"rapidViewId":<board>,"currentStatisticsField":{"id":"none_"},"mappedColumns":[…]}`, each column `{"id"` (omitted for a new one), `"name"`, `"mappedStatuses":[{"id"}]`, `"min":""`, `"max":""}` | 200. The board shows the columns in the array's order, with the names written.                                                                                                                                             |
| A.13 | Columns written, then a status deleted (A.8)                                                                                                                                                                                                                                 | Jira resynchronized the board: the columns came back shuffled and one was renamed `Done copy 1`. Writing the columns again fixed it. **The columns are written last.**                                                     |
| A.14 | Names of project-scoped statuses created as `In progress`, `In review`, `Done`                                                                                                                                                                                               | Returned, and shown on the issue view, in the user's locale (`En cours`, `Revue en cours`, `Terminé(e)`). Board column names keep the names written. `AI testing`, `Human testing`, `Ready` and `Backlog` stay as written. |
| B.1  | `PUT /version/<id> {"releaseDate","description"}`                                                                                                                                                                                                                            | 200, both changed.                                                                                                                                                                                                         |
| B.2  | `PUT /version/<id> {"released":true}` with 5 unresolved issues out of 6                                                                                                                                                                                                      | **200**: Jira releases the version without any check; the issues stay in a released version.                                                                                                                               |
| B.3  | `PUT /version/<id> {"released":false}`                                                                                                                                                                                                                                       | 200, back to unreleased.                                                                                                                                                                                                   |
| B.4  | `PUT /version/<id> {"released":true,"moveUnfixedIssuesTo":"<self URL of another version>"}`                                                                                                                                                                                  | 200: the 5 unresolved issues move to the other version; the resolved one stays. `moveUnfixedIssuesTo` takes the target's `self` URL, not its id.                                                                           |
| B.5  | `PUT /version/<id> {"archived":true}`                                                                                                                                                                                                                                        | 200.                                                                                                                                                                                                                       |
| B.6  | `POST /issue` with `fixVersions` set to the archived version                                                                                                                                                                                                                 | **400** `errors.fixVersions` (an archived version cannot be assigned); no issue created.                                                                                                                                   |
| B.7  | `PUT /version/<id> {"archived":false}`                                                                                                                                                                                                                                       | 200.                                                                                                                                                                                                                       |
| B.8  | `GET /version/<id>/relatedIssueCounts`                                                                                                                                                                                                                                       | `issuesFixedCount` counts **every issue carrying the Fix version** (6 here), resolved or not. Use `issuesUnresolvedCount`, or JQL `statusCategory != Done`.                                                                |
| C.1  | `POST /issue`, a Subtask under a Story, with a Fix version                                                                                                                                                                                                                   | 201. The board shows "Sub-tasks 1/1" on the parent's card.                                                                                                                                                                 |
| C.2  | `create-subtask` by the parent's level, checked against the hierarchy                                                                                                                                                                                                        | Under an Epic it creates a Story or a Task with `parent` = the Epic; under a Story or a Task it creates a Subtask. Jira refuses a Subtask directly under an Epic (Epic → Story/Task → Subtask).                            |

What it changes:

- **Columns are a second contract, apart from the workflow.** The adapter writes statuses through REST v3 and the columns through the GreenHopper API (A.11 and A.12), which is undocumented, can
  change, and needs a classic token: the scoped token cannot call it. `verify` must check the column order and names through the public agile read (A.10), which the scoped token cannot call either, so
  `verify` on the board needs a token that can.
- **Order of provisioning:** project, statuses, workflow with status mappings, deletion of the leftovers, then columns last (A.13).
- **Milestones.** The CLI is the only gate on closing a milestone: count the open tickets first, refuse, or move them to the next version on request (B.4). "Unfixed" means unresolved, so in a
  company-managed project the provisioned workflow must clear the resolution on every non-Done transition (risk 2), or a reopened issue would not move. Count open work with JQL or
  `issuesUnresolvedCount`, never with `issuesFixedCount` (B.8).
- **Archived versions** refuse new issues (B.6).
- **Names.** Compare statuses by id only (A.14), as 8.2 already requires.
- **Status descriptions** are stored and shown in the workflow editor. A Jira board has no per-column description line, unlike a GitHub Projects board.
- **Sub-tasks.** `create-subtask` maps the Jira type by the parent's level (C.2), as section 3.1 says; this run confirmed it.

Proposed setup flow for the SRS (input, not implemented; the Jira branch of `sf workflow` at `src/prompts/workflow.prompts.ts:1128-1143` only stores a URL today, and `:978` offers Jira without
creating anything):

1. New project created by SaaSFoundry (D3), or an existing team project mapped (D2).
2. The preset: Solo (5 statuses) or team (7 statuses, with Ready and Human testing). Both must work: the guards of `workflow-cli.sh` read the statuses from the manifest.
3. Tokens: the scoped token for the runtime; a classic token for the board column setup, which needs the GreenHopper API.
4. Provisioning order: project, statuses, workflow (with status mappings), delete leftovers, **columns last**, releases feature (`PUT /project/<P>/features/jsw.agility.releases`).
5. `verify`: status ids, transitions, column order and names, releases feature.
