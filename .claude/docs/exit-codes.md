# Skill CLI Exit Codes

Every SaaSFoundryAI skill CLI (`workflow-cli.sh`, `github-projects-cli.sh`, `srs-cli.sh`, and the TS entrypoints they dispatch to) shares a common exit code taxonomy so that agents and CI pipelines
can react uniformly.

## Canonical codes

| Code | Meaning                             | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | Success (or "no-op success")        | Operation completed. Includes no-op cases like `eval` finding no FRs, or `list` returning an empty set.                                                                                                                                                                                                                                                                                                                                                                  |
| `1`  | Generic error                       | Unexpected failure: missing dependency (`jq`, `gh`), failed API call, malformed command, filesystem error. Also used by `eval` when `score < threshold` (DRIFT).                                                                                                                                                                                                                                                                                                         |
| `2`  | Rule / gating refusal               | Caller violated a rule the CLI is enforcing, or the tool cannot do what was asked. Today: a guard of `workflow-cli.sh` (no complexity label, no SRS page, a gate not met), a creation of a non-exempt kind on an SRS-enabled project (Rule 8, `workflow-cli.sh create-ticket`, `create-subtask`, `create-epic`), the same run on the board adapter itself, and a board adapter that does not declare the command (see "Board adapters"). Message prints the remediation. |
| `3`  | Missing manifest configuration      | `.saasfoundry.json` lacks a required field for the requested action. Example: `srs-cli.sh` actions when `tools.srs.backend` is unset.                                                                                                                                                                                                                                                                                                                                    |
| `4`  | Unknown / invalid manifest value    | A required field is present but carries an unsupported value. Example: `tools.srs.backend: "foo"` when the adapter registry has no `foo`.                                                                                                                                                                                                                                                                                                                                |
| `5`  | Adapter / integration runtime error | A downstream adapter (Notion SDK, `gh` auth) raised an error that the CLI could not recover from.                                                                                                                                                                                                                                                                                                                                                                        |

## Per-script mapping

| Script                                                              | Codes in use today           |
| ------------------------------------------------------------------- | ---------------------------- |
| `sf-workflow/workflow-cli.sh`                                       | `0`, `1`, `2`                |
| `sf-tool-github-projects/github-projects-cli.sh`                    | `0`, `1`, `2`                |
| `sf-tool-jira/jira-cli.sh`                                          | `0`, `1`, `2`                |
| `sf-srs/scripts/srs-cli.sh` (+ TS entrypoints under `src/srs/bin/`) | `0`, `1`, `2`, `3`, `4`, `5` |

## Board adapters (the contract, #1503)

A board adapter (`sf-tool-<tool>/<tool>-cli.sh`) used to be whatever answered the commands `workflow-cli.sh` sent it. One that lacked a command answered `Unknown command` with exit `1`, which is also
the exit code of a failed read, and the guards of `workflow-cli.sh` let a failed read through so that being offline never wedges the workflow: on a tool without `get-labels`, the SRS and complexity
guards were absent. The adapter now declares what it implements, and `workflow-cli.sh` tells the two apart.

`<tool>-cli.sh capabilities [--json]` prints the declaration, locally (no `gh`, no network, no manifest): `{"contract": 1, "commands": [...], "optional": {"<capability>": [...]}}`. `contract` is the
version of the declaration, `commands` the core (the commands a guard or a rule of `workflow-cli.sh` reads through: `status`, `update-status`, `get-labels`, `get-issue-type`, `get-parent`,
`list-incomplete-children`), and `optional` every other command the adapter implements, grouped by capability (`ticket`, `complexity`, `hierarchy`, `srs`, `milestone`, `ui`, `label`, `issue-types`,
`pull-request`, `find-or-create`, which `sf security ticket` reads: `find-tickets` and `close-duplicate`, #1523, and `close`: `close-ticket`, which `decide` sends, #1530; `spike search` sends
`find-tickets --type`, #1531, and `spike convert` sends `list-children`, of `hierarchy`, and `assign-type`, #1588). `workflow-cli.sh` reads it once per run:

| What `workflow-cli.sh` finds                                                                                                                                                                                                          | Exit      | What it does                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `capabilities` command (it answers `Unknown command` and exits non-zero, or prints nothing), any tool but `github-projects`                                                                                                        | `2`       | Names the tool and the missing contract. Nothing is sent to the adapter, no guard reads through it.                                                                                                                                                             |
| A `capabilities` that answers (exit `0`, and prints something) with something that is no contract: text that is not JSON, not an object, another `contract` version, a shape it cannot read                                           | `2`       | Names the version, or what is malformed. The whole adapter is refused, the GitHub one included: it claimed a contract, so it is not the adapter that predates them.                                                                                             |
| A core command left out, for a command whose guards read it (`update-status` without `get-labels`, `Done` without `list-incomplete-children`, `base-branch` or `create-pr` without `get-labels`, `ticket-facts` without `get-ticket`) | `2`       | `The 'jira' adapter does not declare 'get-labels', which update-status reads through`; that command alone is refused, the guard is never skipped, nothing is read through a base that could not be told. A read that does not read it (`status`) still answers. |
| A command the adapter does not declare (`create-ticket`, `get-ticket`, `milestone`, `label ensure`, `set-ui`)                                                                                                                         | `2`       | `The '<tool>' adapter does not implement …`; that command alone, nothing is sent to it. A caller can tell "cannot" from "broke".                                                                                                                                |
| A command the adapter declares, and that fails with exit `1` (offline, an API error)                                                                                                                                                  | as before | A failed read: the interactive guards let it through, the privileged paths refuse. The UI mockup guard refuses too, with exit `2`: a ticket whose labels were not read may carry `ui` (#1633).                                                                  |
| A command the adapter declares, that a guard reads through and that the adapter refuses with exit `2` (a mapping that does not hold)                                                                                                  | `2`       | Stops the move, or the pull request command, with the reason of the adapter: it will not answer until the project is fixed, so the guard would be off for good (#1578).                                                                                         |
| A ticket labelled `ui` on its way to the review, and an adapter that does not declare `get-ui-validation`                                                                                                                             | `2`       | Refused: nothing can say that the developer validated the mockup. The developer removes the label, or decides (#1578).                                                                                                                                          |
| `workflow.tool: none`                                                                                                                                                                                                                 | as before | No adapter, nothing to declare: the git-only commands answer, a board command exits `1`.                                                                                                                                                                        |
| A `github-projects` adapter with no `capabilities` (a project refreshed in part)                                                                                                                                                      | as before | It is taken to implement what the workflow asked of it before the contract, and says so once on stderr.                                                                                                                                                         |

The last row is the only tolerated gap, and only for an adapter that has no `capabilities` command at all: a project whose GitHub adapter is a hand-edited copy kept beside its `.saasfoundry.new`
sidecar keeps working until `sf update` and a merge refresh it, and `sf status` warns about it. An adapter that answers `capabilities` has claimed a contract: what it prints is read, and refused when
it is no contract, whatever the tool. `sf workflow use` and `sf new --tracker` refuse a tool whose adapter ships no `capabilities` (today `notion` and `linear`) and write nothing; `sf status` reports
a manifest that names one as `fail`, and an installed adapter that is not the GitHub one and declares nothing, or declares a contract the script cannot read, as `fail` too. It also reports as `fail`
an adapter that lacks a core command every move of a ticket reads (`update-status`, `status`, `get-labels`: `WF_EVERY_MOVE_COMMANDS` in `workflow-cli.sh`), since no ticket can move; the others it
lacks are a `warn`.

The Jira adapter (#1578, #1579, #1580) declares the core, the creations, `add-to-project`, `get-ticket`, `edit-ticket`, `comment`, `list`, `set-complexity`, `get-complexity`, `link-subtask`,
`unlink-subtask`, `list-children`, `inspect-srs-tickets`, `find-tickets`, `close-ticket`, `ensure-label`, the four commands of the `ui` marker, `milestone`, and `normal-text` (the capability `text`: a
tool that declares none gives a text back as it is). So `spike convert` exits `2` on a Jira project, with nothing sent to Jira. `close-ticket` exits `2` without the marker `workflow-cli.sh` sets, and
`1` when the ticket is not read back as closed for that reason. `find-tickets` exits `0` with `complete: false` when a ticket could be missing. `jira-cli.sh whoami`, `credentials`, `verify`,
`describe`, `provision` and `capabilities` are its own: they are run directly and are not in the declaration. A project whose Jira adapter is older than that has one with no `capabilities`: it is
refused whole until `sf update` refreshes it.

On Jira, `label ensure` exits `2` for a label Jira cannot hold (a space, more than 255 characters). `get-ui-validation` exits `0` with nothing on stdout when there is no whole record, and `1` when it
could not be read, which the mockup guard refuses. `record-ui-validation` exits `0` once the record is read back, even when its comment could not be confirmed, and `2` where customers could read a
comment.

A creation on Jira exits `0` when the ticket was read back as it was asked, and `2` when it was refused before the ticket was sent. Exit `1` is one of three things, which its message names: nothing
was created (a wrong usage, a parent that is not found, a refusal of Jira), a ticket may exist (the answer was lost and the ticket was not found by its random number: no key is printed, so look in
Jira), or the ticket exists and is not whole. Only in the last case is its key on stdout, and the message says what finishes it. The adapter sends none of them again. A `--milestone` that names no
version, two, or an archived one exits `2` with nothing created. The milestone a child would inherit is left out in the same cases, with a notice, and the exit is `0`.

`edit-ticket` on Jira exits `0` when the ticket was read back with its new text, or held it already, and `2` when nothing was sent: the text is empty or too long, the description holds what a rewrite
would destroy, or the ticket is no longer at the `--if-revision` given. Exit `1` is a wrong usage, a ticket that cannot be read, a refusal of Jira, or an outcome that is not known; the message says
which. The change is sent once, even after a 429. With `--check` nothing is sent, and exit `0` says that it could be. A link whose address is the key of an issue, `[text](PROJ-7)`, which is how Jira's
own links are given back, is sent as a link to that issue on the site, in a creation and a comment too.

An adapter whose board keeps no Markdown says so with three things, which are part of the contract for any tool that gives a `revision`: `sf srs resync-story` then uses them, and asks nothing of a
tool that gives none (GitHub).

- `get-ticket --json` gives `revision`, a word that changes with the title or the description and with nothing else. `edit-ticket --if-revision <revision>` then writes only while the ticket has it,
  and exits `2` otherwise, with nothing sent.
- `edit-ticket --check` makes every check of the write and sends nothing. Exit `0`: it would be taken. When it would take away something no Markdown says, a second line of stdout names it,
  `Loses: <kind>, <kind>` (letters only: `alignment`, `em`, `link`…). A re-sync then only comments. Exit `2`: refused, with the reason on stderr. Anything else: the ticket could not be read.
- `get-ticket --json` gives `bodyLocked`, the kinds (letters only) a rewrite would destroy in the description, and leaves the field out when there is none. `markdown` is the one with a meaning of its
  own: marks of Markdown typed in the description, or two lists that follow each other, would make another text of it. `edit-ticket` refuses these with exit `2`.

`list-incomplete-children` on Jira exits `1`, with nothing on stdout, whenever a child could be missing: a page that was not read whole, a list of the tickets this clone just created
(`saasfoundry/jira-created` in its Git folder) that is there and cannot be read, a line of that list that is not `<id> <key> <time>` (remove it once you looked in Jira), or a clone Git does not open.
A time in the future is no fault. `workflow-cli.sh update-status <ticket> Done` then exits `2`: run `jira-cli.sh list-incomplete-children <ticket>` to see the reason. In two cases a child can be
missed for some minutes with no notice: a ticket made in another clone or by hand is not in that list, and a clock set forward by more than an hour after a creation makes its line read as old.

On Jira (#1580), `milestone list` and `milestone open-tickets` exit `0` or `1`, never `2`, whatever fails: a missing key, a broken mapping and a wrong usage included, since a caller could read `2` as
a tool with no milestones and let a release out. They print nothing on stdout then. `open-tickets` also exits `1` when Jira counts more tickets in the version than it lists, and for up to 15 minutes
while a creation this clone sent got no answer and was not found; `scope` and `readiness` do too. `milestone of` exits `2` for a ticket with several Fix versions, archived ones left out when there is
another, and `1` when it could not be read; no milestone is exit `0` with nothing on stdout. `show` and `scope` exit `2` when two versions read as the same name, and `1` for a name that is not found.
`progress` always exits `0`. An unknown subcommand exits `2`.

Its writes are sent once, and exit `0` only when what Jira then holds was read back. `create` exits `2` when the name exists already, differs by its capitals or spaces only, or passes a limit.
`assign` exits `2` for an archived version, a name two versions share, and a ticket with several. `readiness` exits `2` while a ticket is open or the milestone is empty, and `0` with `--acknowledge`
once the reason is recorded. Exit `1` is a name that is not found, a wrong usage, a refusal of Jira, or an outcome that is not known; the message says which.

`inspect-srs-tickets` on Jira exits `1` the same way, with nothing on stdout, and `sf srs spawn` then exits `10` and creates nothing. It has one more reason: a creation of this clone got no answer (a
file of `saasfoundry/jira-sent` in its Git folder, written before each creation and removed once its outcome is known) and the search does not show the ticket yet. After 14 minutes the search is
believed. `sf srs spawn` also exits `10`, with any ticket tool, while another spawn of the clone holds `saasfoundry/srs-spawn.lock` in its Git folder. `link-subtask` and `unlink-subtask` exit `2` when
the change is not one to make (another parent, a parent that is no Epic, a sub-task), with nothing sent, and `1` when one of the two tickets cannot be read (a parent that is not there), when Jira
refused the change or when its outcome is not known; the message names the ticket and the command that finishes.

The pull request commands (`create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate`) are not in that table: they are the code host's, not the board's (`github-pr-cli.sh`, #1513). Their refusal tests the
host of `origin`, never `workflow.tool`: exit `2` with "needs the code on GitHub" when `origin` is not a repository of GitHub (nothing is sent to it). Whatever the board, they run when the code is on
GitHub. The steps of them that read the board (the Epic check, the line `create-pr` targets, the release milestone gate of `ready-pr`) go through the adapter, refused as above when it lacks the
command or cannot be read: a contract that cannot be read exits `2` and an adapter that is not installed exits `1`, for every tool, as before the commands moved, and the GitHub Projects adapter is
always read. Only where there is nothing to ask are those steps left out, and the command names each one on stderr: `workflow.tool: none` (it says nothing, there is no board) and an adapter of another
tool that declares no contract at all, since the pull request itself never needs the board.

Exit `2` alone does not say that a tool has no milestones (#1619). `sf workflow line …`, `sf status` and `sf security ticket` read the milestones through `workflow-cli.sh milestone list` and
`milestone open-tickets`, and tell its two causes apart by the line on stderr: `The '<tool>' adapter does not implement milestones yet.`, whole, means that the adapter does not declare them, so no
line waits for one and the gate passes. Every release since 1.0.0 prints these words, so older skills keep their answer: do not reword the line on one side alone. Any other exit `2` (a contract that
cannot be read, an adapter that refuses, a script bash cannot parse) is a failed read, like exit `1`: the gate answers `unknown` and exits `1`, and nothing is released or cut. `ticket-facts` is read
the same way, by its own refusals.

`milestone of <ticket>` tells the same two apart for one ticket (#1580). Exit `1` is a failed read. Exit `2` is a refusal, which stands until somebody fixes the ticket (one that is in two releases, on
a board that allows it), so `workflow-cli.sh` never answers in its place and prints the reason of the adapter. The GitHub Projects adapter refuses none: its exit `2` is read as a failed read.

| What reads the milestone of a ticket                                    | Exit `1` of `milestone of`                                | Exit `2` of `milestone of`                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `base-branch`, and `create-pr` without `--base`                         | A warning, the working branch, exit `0`                   | Exit `2`: no branch is printed, no pull request is created                          |
| `update-status <ticket> Done` and its sync, for a merge into a line     | Exit `2`: the ticket stays where it is; retry             | Exit `2`: the ticket stays where it is, with the reason                             |
| `ticket-facts`, for the ticket and its children that are not Done       | Exit `1`, nothing on stdout                               | Exit `2`, nothing on stdout: `sf workflow line move` reports the reason and stops   |
| `create-subtask` without `--milestone`, for the milestone of the parent | The child is created in no milestone, and nothing is said | The child is created in no milestone, with a notice on stderr that gives the reason |

The creation commands (`create-ticket`, `create-subtask`, `create-epic`) are the workflow's too (#1543): `workflow-cli.sh` applies their rules (`ticket-rules.sh`: Rule 8 and its exempt kinds, what a
ticket cannot be, the milestone a child inherits) whatever the adapter, then calls the adapter, which writes the board. The adapter declares the three as a capability and receives them with the
environment `SF_WORKFLOW_ROUTED` (the command that went through the rules), `SF_TICKET_SRS_EXEMPT` (the exempt kind the ticket passes as) and `SF_TICKET_MILESTONE` (the milestone of the parent), set
for that call alone. A creation that is not what the rules read exits `1` (an option a ticket cannot carry) or `2` (Rule 8). A rules file `workflow-cli.sh` cannot read, or a manifest the rules cannot
read, exits `2` and creates nothing: a guard that cannot read is never skipped. The GitHub Projects adapter refuses a creation that did not come through `workflow-cli.sh` with exit `2`, naming the
command to run; the marker is no secret and no security boundary, and the guard hook refuses an agent that sets it.

### A ticket moved outside the workflow (`record`, `drift`, #1578)

A board where anyone can drag a ticket lets a move past every guard. An adapter that can keep the last guarded move beside the ticket says so in `status --json`, with keys that are optional and that
the GitHub Projects adapter does not give:

| Key        | Value                                                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record`   | The last guarded move, `{"status", "at", "by"}`, or `null`                                                                                                                                                                       |
| `drift`    | `null`: the workflow put the ticket where it is. `"moved"`: the board holds another status than the record, or one the workflow does not map. `"unrecorded"`: no guarded move on record. `"unread"`: with `error`, a failed read |
| `statusId` | The id of the status the board holds, when the workflow maps none to it (`status` is then empty)                                                                                                                                 |

The adapter judges the drift, and prints the object even when it fails. `workflow-cli.sh` reads it in one place (`read_ticket_status`) and takes a value it does not know for `"unread"`:

| Path                                                   | `moved`, `unrecorded`                                                                          | `unread`                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------- |
| `status`, `next`                                       | A warning on stderr with the way to keep the status, and the way back when there is a record   | Exit `1`, or `2` when the adapter did   |
| `update-status` by hand                                | The guards run, from the status below, then the adapter warns                                  | Exit `2`, no move                       |
| `transition-drafting`                                  | A warning, and the phase is judged from the status below                                       | Exit `2`, with the reason               |
| The rollup of a parent                                 | The adapter warns                                                                              | A warning, the parent stays where it is |
| The sync of a pull request, ready for review or merged | Exit `2`, no ticket changed, before "already Done". It names the command to run, or the status | Exit `2`, no ticket changed             |

A guard that depends on where the ticket comes from (nature, spike) judges a `moved` ticket **from its record**, not from the status the board holds: dragging a ticket out of AI testing or In progress
would otherwise be a way round it. A ticket with no record (`unrecorded`) is judged from the status it is at, so that one made by hand can be adopted. The first `update-status` then records a status
that no guard saw being reached. In a workflow with Human testing, a move of such a ticket to In review or Done therefore needs what the nature guard asks from AI testing (the `nature:*` label), or an
earlier status recorded first, which the message names. A record that is no status of the workflow counts as none.

The status the board holds counts as well for the nature guard: a `moved` ticket that is **at** AI testing needs its label too, whatever its record says. So does the spike guard: a spike dragged to In
progress leaves it on a decision, or on the board itself. An exit `2` of the GitHub Projects adapter on a read stays a failed read, as it is the code of a cancelled `gh`.

An answer that is no readable object is `"unread"` as well, unless it has the `Status:` line of an adapter without `--json`. For the GitHub Projects adapter alone it stays an empty status. A readable
object without `drift` is read as before.

Two variables go to the adapter, set by `workflow-cli.sh` for that call. The guard hook refuses an agent that sets either.

- `SF_WORKFLOW_ROUTED=update-status`: the move came through the guards. An adapter that keeps the record refuses a move without it (exit `2`), or it would record a move no guard saw as a guarded one.
  `close-ticket` receives `SF_WORKFLOW_ROUTED=close-ticket` for the same reason: on a board whose only way to close is a move to Done, a closing is a move (#1579).
- `SF_WORKFLOW_SYNC_MOVE=1`, with `update-status`: a sync makes the move and nobody watches it. The adapter refuses on a drift instead of warning, since the ticket may have moved after the check of
  the sync.

A move and its record are two calls, and the session often moves the ticket a sync moves (#1582). A `moved` ticket at the target of the sync, whose record is late, is therefore read again after 1, 2
and 4 seconds, by the sync and by the Jira adapter under `SF_WORKFLOW_SYNC_MOVE`. The sync waits only when the record holds a status it acts on. The adapter does not check which status the record
holds, only that there is one: the sync has just judged it. Once the record has followed, there is no drift. If it never follows, or for any other drift, the refusal stands. `SF_WORKFLOW_SYNC_WAITS`
holds those seconds, for the specs: one to three waits of 10 seconds at most, else the default.

### Growing the list, or bumping the version

The invariant is that **no guard is ever skipped because a command is missing**: a guard that cannot read stops the command, naming the command. The core (`WF_CORE_COMMANDS` in `workflow-cli.sh`) is
what keeps that true, so it follows rules:

1. **A command added for a new feature is not core.** Declare it as a capability in the adapter's `optional`, and ask for it where `workflow-cli.sh` sends it (`adapter_declares` / `adapter_permits`).
   No version change, and an older adapter refuses that one command only.
2. **A command a guard or a rule starts reading through joins the core**, in the same change as: `WF_CORE_COMMANDS`, the `require_adapter_commands` call of every command whose guard reads it, and the
   `commands` of every adapter this repository ships. A spec keeps the three equal. An adapter left behind (a project refreshed in part) is refused for those commands only, naming the command, until
   `sf update`: this is why no version is bumped. A command that every move of a ticket reads (the base of `update-status`) also joins `WF_EVERY_MOVE_COMMANDS`, which `sf status` reads to fail, rather
   than warn about, an adapter that lacks it.
3. **Bump `WF_CONTRACT_VERSION`, and `contract` in every adapter, only when an older reader cannot survive the change**: a renamed key, another shape, a command that means something else. Script and
   adapter then refuse each other whole until `sf update` brings both to one release, so it is never done to add a command. A change to the files an adapter deposits is a module-file-set change: read
   `.claude/docs/migration-framework.md` first.

## The Jira project (`jira-cli.sh verify`, `describe` and `provision`, #1577 and #1581)

`verify` exits `0` when no check fails (a warning is not a failure), `2` when at least one does, a refusal with its remediation, and `1` when it could not run: no credentials, `/myself` refused, no
network, a rate limit, a manifest that cannot be read. With `--json`, a run that exits `1` writes nothing on stdout. A fact Jira would not give is a failed check, so it exits `2`. A check that waits
for another one (`reason: "blocked"`, with `blockedBy`) keeps its status in the JSON; the text report groups these as `not checked` and counts them apart from the failures. `describe` exits `2` with
no project key, or when the project or its workflows cannot be read. `jira_type_id`, in `lib/mapping.sh`, returns `2` for a type with no Jira issue type.

`provision --dry-run` (#1581) exits `0` when a Jira project could be created with the key, the name and the two accounts it was given, and prints the calls. It exits `2`, with what to do, for a key, a
name, an account or a list of statuses a new project cannot have, one account for both roles, two sites, a setup account that does not administer Jira, and a key or a name Jira says is taken. It exits
`1` for a wrong argument, no credentials, and an answer Jira did not give. The calls are on stdout with `0` only. Without `--dry-run` it exits `2` before it reads any credentials, unless the marker
`SF_WORKFLOW_ROUTED=provision` says that a person agreed on a terminal: `sf workflow use --create-project` alone sets it, after that answer. With `--json` it prints the object below instead of the
calls.

A creation exits `0` when the project has its statuses and its workflow, whatever is left to do by hand (Releases, the columns of the board), `2` for the refusals above, and `1` for everything else.
With `1` a project may be there: `--json` prints one object, whose `outcome` is `nothing`, `removed` (in the trash of Jira), `left` (there, and not finished), `unknown` (Jira did not say) or, with
`0`, `created`. stderr says the same, after one line for each step. `2` is `nothing`, or `exists` when the key is held by a project that an earlier run created: nothing was created then, and `left`
names it when its description says that it is not finished. A creation Jira refused is `nothing`, and a wrong argument prints nothing on stdout.

The reads of one ticket (`status`, `get-labels`, `get-complexity`, `get-issue-type`, `get-parent`, #1578) exit `1` with nothing on stdout when Jira gave no whole answer: refused, not found, a field
missing, a ticket that left the project. `get-parent` exits `1` too when there is no parent, and says so on stderr with no `Error:`. `status --json` still prints its object then, with `error`
(`not-found` or `unreadable`). A status the workflow does not map is an answer, exit `0`: `status` is empty, `statusId` or a notice on stderr gives its Jira id. They exit `2`, before any call, with no
project key, and `status` and `get-issue-type` with no mapping that holds. `get-issue-type` exits `2` too, after its call, for a Jira type the manifest does not map: a retry changes nothing.

`get-ticket` follows the same rules, and `get-ticket --json` needs the mapping: a status it does not map gives a `boardStatus` of `not mapped: <id>`, never `null`. It exits `1` with nothing on stdout
when one page of the comments was not read whole, when their total disagrees, or when one was deleted meanwhile: a list in part would hide a record. `comment` exits `0` only when Jira gave the id of
the comment. It exits `2` when it says no before it sends anything: a text that is empty, too long or not UTF-8, a closed stdin, a project where customers could read a comment, no project key. It
exits `1` for a wrong argument, a file or a ticket it cannot read, a refusal of Jira ("was not recorded"), and an answer that was lost ("it is not known whether"). Only that last one may have left a
comment: it is never sent again, and the ticket is read before the command is run again.

`normal-text` (#1579) prints a text as Jira will give it back, exit `0`, an empty one included. It reads no credentials and no manifest, and calls nothing. It exits `2`, with nothing on stdout, for a
text that is too long for Jira once converted (both numbers are on stderr) or not UTF-8, and a closed stdin; `1` for a wrong argument or a file it cannot read.

`list-incomplete-children` and `list` need the mapping too, exit `2` without one. They exit `1` with nothing on stdout when one page of one search was refused, cut or of another shape, when Jira warns
that a result is cut, and after 50 pages: `[]` with exit `0` closes a parent, so it is printed only when everything was read. A child is open unless its status is in the Done category. Each one is
read again by its id (`reconcileIssues`), since the search index is late, and one that is not given back is exit `1`, or keeps the state its parent gives when it is a sub-task. A child of another
project is listed by its own key. What stays: a child just created or moved under an Epic is not listed until the index has it, seconds to minutes later. `list` leaves out a ticket that is now in
another project, with a notice on stderr. `list` with a status the workflow does not declare exits `1`, before any call.

The writes on one ticket (`update-status`, `set-complexity`, #1578) exit `0` only when Jira confirmed the result, and print one `✓` line then, nothing on stdout otherwise. Both exit `2`, before any
call, with no project key. `update-status` exits `0` when the ticket was read back at the status and the move is on record. It exits `2`, with no write, when it did not come through `workflow-cli.sh`
(`SF_WORKFLOW_ROUTED`), when the mapping does not hold, and, under `SF_WORKFLOW_SYNC_MOVE`, when the ticket was moved outside the workflow. It exits `1` for everything else: an unknown status, no
transition that can be sent, a refusal of Jira, and a move that was made or may have been made without its record. stderr tells these apart and names the command to run, which is always safe: it reads
first, never repeats a move that was made, and only writes the record when nothing else is missing. After a sync, that command is `update-status` by hand, since a sync refuses a ticket with no record.
`set-complexity` exits `1` when the answer of Jira does not hold the new level and no other.

`sf workflow use` on a Jira project exits `0` when the workflow is applied. It exits `2`, and writes nothing, when the key or the mapping is missing, refused or not confirmed, when `describe` exits
`2`, when a check of `verify` fails, or when the manifest changed meanwhile. It exits `1`, and writes nothing, when the adapter could not run to its end, or for an option the tool does not take. Once
the mapping is written, a file kept because it was edited or an app that is not here is named and leaves the exit at `0`; an adapter or an app that could not be written makes it `1`. An app folder
that is itself a link leaves `0`, since it belongs to another checkout, as an absent one does; a link inside an app makes it `1`, since that app was to be written and was not.

## The queue of full runs (`sf ci queue run`, #1330)

`run` exits with the code of the command it wraps, passed through. Its own codes: `75` (EX_TEMPFAIL) when no slot came in time (`--wait`) or none was free under `--no-wait`, the holders named and a
retry within the lease keeping the place; `1` when the queue cannot be used (no Git checkout, an unwritable queue directory, no command after `--`, a bad argument).

## The CI placement (`sf ci placement`, `sf ci resources list`, `sf ci policy set`, #1415 and #1416)

`placement` and `resources list` exit `0` even when the `ci` block has issues: the default is read and the issues are printed with their remediation. `policy set` exits `2`, "said no on purpose", for
a resource that is not declared, a mode that is not `fixed`, a `resource` that is missing, a `ci` block that does not hold (a key of `ci.resources` that the manifest never holds, an address or a
credential, included), a kind of work that no resource can take under the hard constraints (the preview is printed, then the kind and what to declare, with `--yes` and with `--dry-run` as well; a
recorded placement that is no longer what the constraints give is not a refusal: the command records it again), and a placement nobody validated (no `--yes` and no terminal, or `--json`, which never
asks: the preview is printed and nothing is written). It exits `1` when the command cannot be used: no checkout or no `.saasfoundry.json`, a manifest that is not JSON, a `ci` block changed since the
preview, or a manifest write that is refused (a technical transition in progress, a file that changed under the lock).

`sf ci generate` (#1419) exits `2` when it refuses on purpose and writes nothing: the reading of the placement reports a `state` or a `key` issue (or a `shape` one outside `ci.overflow`), a place that
a hard constraint refuses (a self-hosted runner on a public repository included, and on one whose visibility could not be read, which is treated as public), or a local CI whose statuses cannot be
baked into the workflow. A workflow the developer edited is not a refusal: it is left as it is, the render goes to a `.saasfoundry.new` sidecar, and the command exits `0`; a sidecar that is a link is
left alone and reported. It exits `1` when the command cannot be used: no checkout or no `.saasfoundry.json`.

`sf ci machine analyze` and `sf ci machine commit` (#1420) exit `2` when they say no on purpose, and nothing connected or was written: `analyze` has no consent to the commands it prints (no `--yes`,
and no terminal or `--json`, which never asks); `commit` has a machine nobody validated (the preview is printed first), a `ci` block that does not hold (the reading reports an issue, or a part of `ci`
that is not the shape a machine can be recorded in), or a machine that the last analysis found to look like shared hosting while `--terms-allow-ci` is absent (the statement is the first thing printed,
before any preview or proposal, and `--dry-run` and `--from-analysis` are refused the same way). They exit `1` when the command cannot be used: a label, an SSH alias, an option or a value that does
not hold (the message names the option, never the value), a word after the label or after `--` that nobody asked for, a `--clear` key that does not hold or that is given with the flag that sets it, a
cap above what the last analysis measured on the machine (the message names the capacity), an analysis that was interrupted or that is of another platform than the one given or recorded, the store the
clone keeps beside its Git directory being a link, readable by others, not valid, locked by another command for too long or locked by something that is not a lock file (it is read, and its lock taken
and given back, before anything connects), a machine that cannot be reached or is not supported (the report is printed first, and says why), a `ci` block changed since the preview, or a write that
failed (for `analyze`, after the report was printed). A report, a `--dry-run` (an `analyze --dry-run` needs no alias), a "no" at the prompt and a machine already recorded as shown exit `0`, and so
does a `commit` of a machine under a label that GitHub gives to runners (`linux`, `x64`, `ubuntu-latest`...): it warns, since it cannot know whether the machine is meant for a runner or for an
executor only, and refuses nothing (`join --as runner` and `sf ci generate` are where such a label is refused).

`sf ci machine join` (#1420) follows the same convention. It exits `2` when it says no on purpose, and nothing was written: a machine that no entry records, or that records no commitment (the message
names `sf ci machine commit <label>`, and never says back a label nobody recorded), a runner (`--as runner`) under a label that GitHub gives to runners (`linux`, `x64`, `self-hosted`, `ubuntu-latest`,
`macos-15`...: refused before anything is read, an executor can still drive that machine), a runner (`--as runner`) of a repository that is public or whose visibility could not be read (treated as
public: no option lifts it, `--yes` and `--dry-run` included), a push remote that is not a repository on github.com, a Mac or a Windows machine joined as a runner (#1423: nothing there holds a process
to the cores and the memory its owner commits, so it joins through an executor only; the refusal comes before any kit is rendered and the message names `--as executor`), a `ci` block that does not
hold, or a join that nobody validated (no `--yes`, and no terminal or `--json`, which never asks; the preview and the kit are printed first). It exits `1` when the command cannot be used: an `--as`
that is missing or is not `runner` or `executor`, a label that does not hold, a registration token passed as an option (`--token`, `--registration-token`: it is never read or said back, and a word
after the label is refused by its count without being said), a value the kit cannot hold (a repository or owner name that cannot be quoted in a script, a runner service whose name the runner would
cut, a memory cap under 64 MiB), a `ci` block changed since the preview, or a write that failed. A `--dry-run`, a "no" at the prompt and a machine already recorded as shown exit `0`.

`sf ci machine verify` (#1423) reads, read-only and over SSH, what the service of a Linux runner really has, and compares it with the limits of the commitment. It exits `0` when the limits are in
effect, when the commitment holds no cap and no priority (nothing to verify: nothing is contacted), for a `--dry-run` and for a "no" at the prompt. It exits `2` when it says no on purpose: the limits
are NOT in effect (the exact difference and the steps that put them in effect are printed first), no consent to the commands it prints (no `--yes`, and no terminal or `--json`, which never asks), a
machine that no entry records, a Mac or a Windows machine (no service of a runner), a machine that is not recorded as a self-hosted runner, or a push remote that is not a repository on github.com (the
service is named after it, so nothing is contacted: `--dry-run` included). It exits `1` when it cannot be done as given: a label, an alias or an option that does not hold, no alias known for the
machine, a runner service whose name the runner would cut, a memory cap under 64 MiB, a machine that cannot be reached, answers as another system than Linux or ends its session before it has answered
everything (a machine that cannot be read is never "in effect" and never a difference), or a store that does not hold. It changes nothing on the machine and keeps nothing in the clone.

`sf security classify` (#1522) exits `0` for every answer it gives, whatever the verdict: `own`, `shared`, `split`, `not-scan`, and `not-classified` with any of its reasons, a missing `gh`, a missing
access, an expired artifact or no network included. The verdict is a field of the JSON (`securityClassifyVersion` 1), not a failure of the command, and an agent that read a non-zero code of a command
it ran would read it as the command breaking. It exits `1` when the command cannot be used: no `.saasfoundry.json` or one that is not JSON, a `--pr` that is not the number of a pull request, a
`--check` that is empty or longer than 500 characters. With `--json` that failure is still one JSON line, `{ "securityClassifyVersion": 1, "error": "<what is wrong>" }`, so a reader of the stream has
the version of what it reads and tells it from an answer by its `error` key. It never exits `2`: it has no rule to refuse on, it only says what it can tell.

`sf ci machine remove` (#1421) takes a machine out of `ci.resources.machines`, with what names it, and follows the same convention. It exits `2` when it says no on purpose, and nothing was written: a
machine that no entry records and of which the clone keeps nothing (the message never says back a label nobody recorded), a `ci` block that does not hold, a kind of work that the removal itself would
leave with nowhere to run (named first, before any question, with the resources the constraints accept for it: `--yes` and `--dry-run` do not change it, and only `--move <kind>=<resource>` names where
it goes; a kind that had nowhere to run before and still has none is named and does not stop it), a project that `sf ci generate` would refuse once the machine is gone, or whose generated workflow
would move work that did not run on the machine, a `--move` that the constraints refuse (a resource that is not declared once the machine is gone, or one a hard constraint refuses for the kind), or a
removal that nobody validated (no `--yes`, and no terminal or `--json`, which never asks; the preview is printed first). It exits `1` when it cannot be done as given: a label, a `--move` or an option
that does not hold, a `--move` for a kind that did not run on the machine, a `ci` block that changed since the preview, a store of the clone that does not hold, or a write that failed (the manifest is
written first and what the clone kept of the machine after it: the message says which one was written, and a second run removes what is left). A `--dry-run` that leaves no kind without somewhere to
run because of the removal, a "no" at the prompt and a removal exit `0`. It runs nothing on the machine and on GitHub, and holds no token.

`sf ci machine commit --when-busy` (#1423) follows the convention of `commit`: a value that is not `wait` or `next`, and `--when-busy` for a machine recorded as a self-hosted runner (only an executor
reads it), exit `1`, and nothing is written.

`sf ci events` (#1423) only reads the manifest and the journal of an executor in the Git directory of the clone. It exits `0` for any reading, a journal that is not there ("No executor has recorded
anything here") or only partly readable included: that is a degradation and not an error. It exits `1` when it cannot be used as given: a `--machine` the project does not declare, a `--since` that is
neither a day nor an instant with its zone, a `--limit` outside 1 to 500, or no Git checkout or no readable `.saasfoundry.json`. It never exits `2`: it asks nothing and refuses nothing on purpose.

`sf ci executor` (#1425) exits `0` for any answer, no executor detected included, and `1` outside a Git checkout. `sf ci guide` (#1425) reads nothing and exits `0`, or `1` for a step it does not have.
`sf ci policy set-needs` (#1425) follows `policy set`: `2` for needs that nobody validated or a `ci` block that does not hold, `1` for a kind or a value that does not hold, nothing to record, or a
`ci` block changed since the preview, and `0` for a write, a `--dry-run`, a "no" at the prompt or needs already recorded.

`sf security ticket` (#1523) files a shared blocker once, through the ticket tool, and it exits `0` for every answer it gives: a ticket `created` or `reused` (or that it `would-create` or
`would-reuse` with `--dry-run`), and a check that is `not-shared`, whatever its reason. It exits `2` when it says no on purpose, and creates nothing: `unsupported` (the project has no ticket tool, its
adapter is not installed, declares no contract or one it cannot read, or does not declare the capability `find-or-create` or a ticket command the flow sends, and the answer names what is missing and
lists the advisories to file by hand) and `refused` (a search of the list of issues did not reach its end, an advisory has an id that is not an advisory id, there are more advisories than a ticket
holds, the ticket to reuse is full or, on Jira, holds what cannot be written again (an image, a mention), a ticket holds the marker of an advisory and not one generated block the command can read, the
account the command runs as cannot be told or its ticket is one the repository does not believe, the rules of ticket creation of the project refuse a bug, or the milestone being prepared could not be
read; the message says when a ticket was written before the rule applied). It exits `1` when it cannot be used (no `.saasfoundry.json`, a `--pr` that is not the number of a pull request, a `--check`
that is empty or longer than 500 characters, with `{ "securityTicketVersion": 1, "error": "<what is wrong>" }` under `--json`) and when a call to the ticket tool failed (`failed`: the search, the
creation, or a write), the answer then saying which ticket was created or written before it, or that a ticket may exist. The remediation of a `2` is in the answer (`reason`, `missing`, `message`),
never an escape hatch: the command applies none.

`sf security unblock list` and `verify` (#1525) exit `0` for every answer they give, whatever it says of the pull requests (`ready`, `not-ready`, `merged`, `evaluated`, `not-merged`), `2` when they
say no on purpose (`refused`: a ticket or a fix pull request that is not the one of a shared blocker, or a record that cannot be written into the body; `unsupported`: the forge or the ticket tool) and
`1` when they cannot be used or a call to GitHub or to the ticket tool failed. Neither merges, pushes or re-runs anything, and `verify` writes one record in the ticket and nothing else.

The life of a spike asks one list of commands of an adapter (`SPIKE_LIFE_COMMANDS` in `workflow-cli.sh`, #1579): `get-ticket`, `comment`, `get-issue-type`, `update-status`, `create-ticket`,
`close-ticket`, `find-tickets` and `list-incomplete-children`. On one that lacks any of them a spike could enter In progress and never leave it, so `create-ticket spike`, `spike show`, `spike record`,
`spike revive`, `spike convert` and `decide` exit `2`, name every command that is missing and send nothing; `update-status` exits `2` for a spike on its way to In progress or further, and lets one
that is there go back. A `github-projects` adapter that lacks one is a copy older than the script: the message names `sf update`, and `spike show` still answers. `spike search` asks for `find-tickets`
and `get-ticket` alone.

A recorded decision still stands on such an adapter, whatever the tool: `update-status` exits `2` for a dropped or answered spike, to In progress as to Backlog, and a parked one may only stay in
Backlog. When the decision cannot be read, because the adapter does not declare `get-ticket`, or is a GitHub one older than the contract that does not answer, `update-status` exits `2` for a spike
that is closed or Done, or whose status cannot be read, and names `sf update`; any other one moves, with a warning. A read that fails on an adapter that does declare `get-ticket` exits `2`, but for an
open spike In progress on an adapter that lacks a command of the list, which has no other way out: it goes back, with a warning.

An adapter may declare `normal-text <file>` (capability `text`): it prints the text as a ticket of its board gives it back, with no call. The spike commands then compare what they read with that form,
which they never post. A text given to a command is posted as it was given; what was read from the ticket is posted as the board gave it back: the sections a new revision carries over, and the title
that `decide go --finish` takes from the record. An exit `2` of `normal-text` means a text longer than a ticket takes, and nothing was sent; any other failure stops the command, since a text that
cannot be compared would be posted twice.

`workflow-cli.sh spike show` and `spike record` (#1529) exit `2` when they say no on purpose, and nothing was posted: the adapter lacks a command (above), the ticket is not a spike, the update was
written from another revision than the current one, it changes the Decision section, the Decision section was edited by hand (the message says what to put back), a revision was damaged by hand, or
written by a trusted author and edited since by an account that does not count (the message names the comment and its repair), the adapter does not say who wrote a revision (`authorAssociation`), or
its `comment` exits `2`, which means that it sent nothing (a text too long). They exit `1` for a call that cannot be used (its options, a file that does not read as sections), for a ticket whose type
or comments could not be read, for a ticket that was read and has no record or no such revision (the message tells the two apart), and for a post that the tool did not confirm, whose text is not read
back, or that landed at the same time as another one. `create-ticket spike` exits `1` when the ticket exists without its record, naming the command that posts it. An update that changes nothing, and
`--empty` on a spike that has a record, exit `0` and post nothing.

`workflow-cli.sh decide` (#1530) exits `2` when it says no on purpose, and nothing was done: the adapter lacks a command the decision needs, the ticket is not a spike, the decision was taken on
another revision than the current one, a `go` asks for a delivery ticket the SRS ticket gate does not exempt, the spike has a pull request or a child that is not `Done`, it is closed, it already led
to a ticket or a ticket says it comes from this very decision, `--finish` names another decision than the recorded one or the brainstorm changed after it, the decision is longer than a comment may be,
or it runs in a delegated worktree. It exits `1` for a call that cannot be used (its options, an empty text, a condition that cannot wake the spike up), for a read that failed, and for a decision that
is recorded and not carried out to its end (a created ticket that still lacks its board place, type or complexity, or two runs that each created one, included): the message then says what was done and
names the `--finish` command. A decision that was already carried out exits `0`. A Decision section edited by hand, and a ticket where words were typed on the line that names its decision, exit `1`
with the lines to put back, before anything is written; `update-status` and `spike record` exit `2` for the first. A ticket that holds that line whole, line breaks and marks aside, is taken before the
ones that only mention it.

`workflow-cli.sh spike search` (#1531) exits `0` once every spike was read, whether one matches or none does. It exits `1` for a call with no word, and whenever something was not read: the list failed
or was cut short, a spike could not be read, a record is damaged, or edited by an account that does not count. What it found is still printed, and stderr says what is missing. It exits `2` when the
adapter lacks a command it needs. `workflow-cli.sh spike revive` exits `2` when it says no on purpose: the adapter lacks a command, the ticket is not a spike, it was decided `go`, its decision is not
finished, `--from` names another revision than the current one, the revision is longer than a comment may be, or it runs in a delegated worktree. It exits `1` for a call that cannot be used, a spike
with no decision, a read that failed, and a revival that is recorded and not carried out to its end: the same command finishes it. One already carried out exits `0`. `update-status` exits `2` on a
spike whose decision stands, and on one whose record cannot be read.

`workflow-cli.sh spike convert` (#1588) exits `2` when it says no on purpose, and nothing was done: the adapter lacks a command, the project declares no `sf-spike`, its code is not on GitHub, the
ticket is an epic, closed, off the board, in another status than Backlog or In progress (or its last guarded status is a testing one, In review or Done, where the adapter gives a `drift`), an SRS
drafting ticket or a child delivered on its parent's pull request, it has a child, a branch, a commit or a pull request, its record is damaged, it is a spike that has no record, a comment of an
account that does not count already holds this conversion, or the command runs in a delegated worktree. It exits `2` too when a text is longer than a comment may be: the ticket keeps its type, and the
message says what to shorten. It exits `1` for a call that cannot be used, for a fact that could not be read (named, nothing was done), and for a conversion that is not carried out to its end: the
message says what is missing, and the same command finishes it. A ticket already converted exits `0`. `get-issue-type` exits `3` for a ticket that was read and has no type, which `1` (a failed read)
does not say; a caller that takes every other code than `0` as "unknown" needs no change. `assign-type` exits `2` for `sf-spike` outside a creation and a conversion, before anything is read.

## The ticket key (`sf workflow set-ticket-key`, #1575)

`0`: the project is as asked, changed now or already, a switch that was cut short included; a generated file the project edited is kept beside its `.saasfoundry.new`, and the command names every file
left to change by hand. `2`: refused and nothing was written (no argument or more than one, a value that is no project key, a key with `workflow.tool: github-projects`, no `workflow` block, a manifest
whose `workflow` or commit pattern has the wrong type, an app manifest that is not JSON, a `.saasfoundry.new` that is a link or that someone changed, an app of a multirepo project beside its root);
the remediation is printed. `sf workflow use` exits the same way when it takes a project back to numbers. `1`: a step failed (a manifest that is a link or changed during the run, a file that cannot be
written) and every file was put back; the message names a file that could not be, and says when the change did land and only the check after it failed.

## Rules for new CLIs

1. **Prefer `2` for "the CLI said no on purpose"** — reserve `1` for actual errors. This lets agents recognise a rule refusal and try the remediation path (e.g. add `--bypass-srs <reason>`) without
   treating it as a bug.
2. **Print the remediation alongside the error** — every non-zero exit should tell the caller exactly what to do next. Do not rely on callers reading the source to understand the failure.
3. **Never squat codes `3`, `4`, `5` for generic errors** — they are manifest-shape / adapter-specific, used by SRS today. If you need a new category, document it here first.
