# GitHub Projects Integration

The `sf-tool-github-projects` skill is the reference adapter for the SaaSFoundryAI v1 workflow. It connects configured statuses, complexity, and native sub-issues to GitHub Projects V2 and GitHub
Issues.

GitHub Projects is currently the only adapter that covers the complete v1 delivery workflow. The [adapter contract](#the-adapter-contract) says which commands an adapter has, and the workflow scripts
require it. Jira declares its own and can be selected: tickets and milestones go through the workflow, see [what works today](/skills/tool-skills#what-works-on-jira-today). The Linear adapter is
experimental and cannot be selected yet. Notion provides the complete v1 SRS backend, not a complete ticket-workflow adapter.

## Data model

Two independent axes shape a delivery ticket:

| Axis           | Storage                                              | Responsibility                         |
| -------------- | ---------------------------------------------------- | -------------------------------------- |
| **Status**     | Projects V2 single-select `Status` field             | Current phase in the configured route  |
| **Complexity** | GitHub label `complexity: bug\|low\|medium\|complex` | Depth of analysis, testing, and review |

A status is not a label, and complexity is not a phase column. Keeping them independent lets the team change the risk level without moving the ticket.

## Prerequisites

- A GitHub Projects V2 board whose `Status` field contains the selected preset's statuses.
- The four complexity labels. `sf new` creates them; when it could not, `.claude/docs/github-labels.md` lists the commands.
- `gh` authenticated with `project` and `repo` permissions.
- `.saasfoundry.json` configured with the board URL and branches.

The Team preset expects seven statuses and Solo expects five; both ship complete guards. A Custom template can align the board with statuses saved in the manifest, but its route needs team-authored
status documents and guard extensions before use.

```json
{
  "workflow": {
    "projectUrl": "https://github.com/orgs/<owner>/projects/<number>",
    "workingBranch": "develop",
    "prTargetBranch": "develop"
  }
}
```

## Adapter commands

GitHub operations are implemented by `.claude/skills/sf-tool-github-projects/github-projects-cli.sh` and orchestrated through `sf-workflow`:

| Command                                                | Purpose                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| `create-ticket <kind> <title> [--body-file <file>]`    | Create a top-level ticket in Backlog, typed and complexity-labelled |
| `create-subtask <parent> <title> [body]`               | Create an issue and attach it as a native sub-issue                 |
| `create-epic <title> [body]`                           | Create an Epic in Backlog                                           |
| `ensure-issue-types [--dry-run]`                       | Create the missing issue types of `workflow.issueTypes`             |
| `status <ticket>`                                      | Read its Projects V2 status                                         |
| `update-status <ticket> <status>`                      | Move it to a configured board option                                |
| `set-complexity <ticket> <level>`                      | Replace its complexity label                                        |
| `get-complexity <ticket>`                              | Read its current complexity                                         |
| `get-ticket <ticket>`                                  | Read its title and body                                             |
| `get-ticket <ticket> --json`                           | Read it fresh as JSON: body, state, labels, board status, comments  |
| `edit-ticket <ticket> --title … --body-file <file\|->` | Rewrite its title and body (a body comes from a file or stdin)      |
| `comment <ticket> <file\|->`                           | Post a comment from a file or stdin                                 |
| `create-pr <ticket> --draft`                           | Open or reuse the draft PR for feature testing                      |
| `draft-pr <ticket>`                                    | Return an existing ready PR to draft for retesting                  |
| `create-pr <ticket>`                                   | Create or mark the PR ready for code review                         |
| `create-pr <ticket> --base <branch>`                   | Open the PR against that branch (a line), not the PR target         |
| `milestone of <ticket>`                                | Print the title of the ticket's milestone                           |
| `milestone open-tickets <name> --json`                 | List the open tickets of a milestone, for the milestone gate        |
| `list-incomplete-children <ticket>`                    | List native children whose board status is not `Done`               |

Status names come from the board and manifest. The orchestration layer must not invent them.

### A ticket is created through the workflow, not the board

You create a ticket with `.claude/skills/sf-workflow/workflow-cli.sh create-ticket | create-subtask | create-epic`, whatever the ticket tool (#1543). Before it routes to the adapter, `workflow-cli.sh`
applies the rules of creation, which live in `ticket-rules.sh` next to it and are the same for every board: rule 8 (with `tools.srs.backend` set, a ticket of no exempt kind comes from a drafted SRS
page, or carries `--bypass-srs <reason>`; the exempt kinds are `tools.srs.ticketGate.exempt`), what a ticket cannot be (`--drafting`, `--internal` and a nature are checked against each other) and the
milestone a child inherits from its parent. The adapter then writes the board and nothing else: it does not read the SRS, so a board other than GitHub Projects gets the same rules without copying
them.

`github-projects-cli.sh create-ticket | create-subtask | create-epic`, run directly, creates nothing: it exits `2` and prints the `workflow-cli.sh` command to run (in a project that holds only this
tool skill, it says to install the workflow skill with `sf update`). The environment that `workflow-cli.sh` sets for that one call (`SF_WORKFLOW_ROUTED`) is no secret and no security boundary; it
tells a script that the rules ran, and the guard hook refuses an agent that sets it, like a bypass variable, in the forms it reads (a script file that sets it is out of its reach). A `workflow-cli.sh`
or `ticket-rules.sh` that cannot be read, or a manifest the rules cannot read, exits `2` and creates nothing: a guard that cannot read its input is never skipped. Closing a ticket
(`update-status … Done`) and reopening it on any other status stay in the adapter.

The four pull request commands in this table (`create-pr`, `draft-pr`, `ready-pr` and `local-ci-gate`) are the code host's, not the board's: they run through `github-pr-cli.sh`, and
`github-projects-cli.sh` only forwards to it. See the section "Pull request commands: the code host, not the board" below.

### A ticket that belongs to a line

`workflow-cli.sh base-branch <ticket>` names the branch a ticket starts from and its pull request targets: its stream's branch, or the line of its milestone, or else the PR target (see
[Branching a ticket from its line](/guide/workflow-system#branching-a-ticket-from-its-line)). `create-pr` asks it, then passes the answer to this adapter as `--base`, and the adapter opens the pull
request against that branch. The adapter does not decide lines: it opens against the branch it is given. A release pull request ignores `--base` and goes to the release branch, and a delivery pull
request refuses the release branch as its base. `milestone of <ticket>` is the one read the workflow CLI needs from the board for it. `milestone list --json`, which `sf workflow line list` reads, is
the other: a ticket tool that answers neither leaves every ticket on the PR target, with a warning.

### A line that waits for its milestone

`sf workflow line gate` asks the board a third question, `milestone open-tickets <name> --json`: the open tickets of the milestone, as a JSON array of `{ticket, title, url, parent}` (`url` and
`parent` are `null` when there is none, and a pull request is never listed). The adapter answers from the whole list or not at all. An unknown milestone, a failed call, and a list shorter than the
open count of the milestone itself (GitHub's issue index can lag behind) exit 1 with nothing on stdout, and the gate then refuses: a project that has milestones never passes on a list it could not
read. A ticket tool without milestones answers `milestone` with exit status 2, and every line is free. `ready-pr` of a release ticket runs the gate itself; the rules are in
[The milestone gate](/guide/workflow-system#the-milestone-gate).

### Pull request commands on a branch the host named

`create-pr`, `ready-pr` and `draft-pr` work on the ticket's branch: the one `workflow.branchNaming` gives for that ticket (`feature/{N}-…` or `fix/{N}-…`, or the release convention for a release
ticket). That is the current branch whenever it follows the naming, and nothing changes then.

A delegated agent started with Claude Code's `isolation: "worktree"` is on a branch the host named, `worktree-agent-<id>`, and pushes its work to the ticket branch from there:

```bash
git push origin HEAD:feature/42-add-export
.claude/skills/sf-workflow/workflow-cli.sh create-pr 42 --draft
```

`create-pr` accepts that checkout when **origin holds the ticket's branch at the local `HEAD` commit**: the work has been pushed in full, and the pull request carries exactly what is checked out.

- **Without `--head`**, the CLI looks for the feature or fix branches of the ticket on origin that point at `HEAD`. Exactly one is used, and the command prints a line saying which. None, or several,
  is refused with an error that names `--head`. Release branches are never searched for: they carry no ticket number.
- **With `--head <branch>`**, the branch is the one named. It must follow the ticket's `branchNaming` (a release branch is allowed where the command allows a release pull request), and origin must
  hold it at `HEAD`. This is the way out when several branches are at `HEAD`.

Everything else is refused, and the message says why: a branch missing from origin, a branch pushed but behind `HEAD` (push again: `git push origin HEAD:<branch>`), and the branch of another ticket,
even at `HEAD`. A pull request is never promoted from a branch that is not provably the checked-out work, so another developer's branch cannot be taken by mistake.

From there the branch is the ticket's own. `create-pr` pushes nothing, because origin already holds it, and opens the pull request from that branch (`gh pr create --head`). The board linkage, the
`Resolves #<ticket>` line, the base branch and the guards are those of any other ticket branch.

### `ready-pr` and `draft-pr` from the primary checkout

With delegated delivery, the session changes the draft state of a ticket's pull request from the primary checkout, on the working branch, while the ticket branch lives in the agent's worktree. There
is no need to enter that worktree:

```bash
# On develop, in the primary checkout
.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42
.claude/skills/sf-workflow/workflow-cli.sh draft-pr 42 --pr 123
```

When the current branch is not the ticket's, `ready-pr` and `draft-pr` do not look at the local `HEAD`. They find the pull request on GitHub:

- **Without an option**, the ticket's one open pull request of this repository whose head branch follows the ticket's `branchNaming` (feature or fix) is used, and the command prints a line naming it.
  When none matches, the command refuses. Several are refused with the list of candidates (`#123 (feature/42-…), #124 (fix/42-…)`): pick one with `--pr <number>`.
- **With `--pr <number>`**, the pull request is the one named. Its head branch must still follow the ticket's naming, unless the pull request resolves the ticket (see below).
- **With `--head <branch>`**, the open pull request of that branch is used.

The pull request's head commit must be the commit origin holds for its branch, and that commit is the one the local CI gate checks. On the ticket branch itself nothing changes: the local `HEAD`,
origin and the pull request must all match. The nature axis is enforced by `update-status` as before: the In review transition still requires a non-draft pull request, and Human testing a draft one.

### One pull request that delivers several tickets

A pull request may deliver several tickets, for example the stories of one Epic. Its body then carries one line per ticket, each reading exactly `Resolves #<ticket>`:

```markdown
Resolves #170 Resolves #171 Resolves #172
```

A ticket with no pull request of its own finds that one: an open pull request of this repository, from another ticket's branch, into the PR target, whose body names the ticket on such a line or that
GitHub links to it as a closing reference. The ticket's own branch always wins. This holds for `ai-status`, `ready-pr`, `draft-pr` and `local-ci-gate`, for the PR-state guard of Human testing and In
review, for the PR-merged guard of Done, and for the pushed-commits guard of AI testing, which then checks the branch of that pull request. A line that only mentions the ticket (`See #171`), a fork,
or a pull request into another branch does not count. Two pull requests that both resolve the ticket are two open pull requests of that ticket (see "Several open pull requests for one ticket" below).

`sync-pr-review` moves every ticket the pull request resolves: the closing references GitHub verified on a pull request into the default branch, the `Resolves` lines on any other target. When it
cannot move one of them, it still moves the others and ends with one line per ticket that names the cause; the check then fails. The same ticket on two `Resolves` lines is refused.

A merge never skips the review. When the ticket of a merged pull request is not In review, nothing moves and the check stays green, with a warning on the run that gives the status of the ticket. It
names no command: the developer decides what comes next.

With GitHub Projects, the job that runs it, `.github/workflows/pr-review-sync.yml`, comes with the workflow. With Jira it is installed only when you ask, because it needs a Jira token in the secrets
of GitHub: see [Pull requests that move tickets](/skills/tool-skills#pull-requests-that-move-tickets), which also says what each result of a run asks of you. Without the job, move the tickets with
`update-status`.

On a board that keeps a record of the guarded moves, such as Jira, the sync refuses a ticket that somebody else moved. When the ticket is already where the sync takes it and only its record is late
(it still holds the status before), another run of the workflow may be moving it: the sync reads it again for about 7 seconds before it refuses. In the log of a pull request check, which anybody can
read in a public repository, the children that keep a parent open are named by their key and their status, without their title, unless the board is GitHub Projects. The keys and the names of the
statuses are still there.

### A pull request stacked on another branch

A ticket's own pull request is found by its head branch (`feature/{N}-…` or `fix/{N}-…`), **whatever branch it targets**. A pull request stacked on another ticket's branch, or one into a work stream,
targets that branch rather than the PR target, and it is still the ticket's one pull request: `ai-status`, `ready-pr`, `draft-pr`, `local-ci-gate`, `create-pr` (which reuses it instead of opening a
second one), the PR-state guard of Human testing and In review, and the open-PR check of the Done guard all find it.

Two things stay refused: a pull request from another repository, and a delivery branch's pull request into the release branch. The PR-merged guard asks for a merge into the PR target, where the work
has to arrive, or into the ticket's own line (see [Done and review on a line](/guide/workflow-system#done-and-review-on-a-line)), and a pull request that only resolves the ticket from another ticket's
branch (see above) still has to target the PR target.

### Several open pull requests for one ticket

A ticket whose work is split into stacked pull requests, or that has a follow-up pull request, has several open at once. `update-status` checks every one of them:

- **In review** needs each one out of draft. A refusal names the drafts: `Still a draft: #124 (feature/42-part-two)`.
- **Human testing** needs each one a draft, and runs the local CI gate on each head (`local-ci-gate <ticket> --pr <number>`, once per pull request). A refusal names each pull request whose gate is not
  green.
- A pull request whose draft state cannot be read refuses the move and is named.

The commands that act on one pull request do not guess: `ready-pr`, `draft-pr` and `local-ci-gate` take `--pr <number>` to pick one, and `ai-status`, which publishes on the head of one pull request,
refuses until one is left. Two open RC pull requests that close one release ticket stay refused as ambiguous.

### A release ticket

A release ticket is delivered by its RC branch (`workflow.branchNaming.release`, `rc-{version}` by default) and by that branch's pull request into the release branch. The pull request's title names
the ticket (`chore(#42): release v1.0.0`) and its body has one line that reads exactly `Closes #42`. Move the ticket while the branch and the pull request exist:

| Move            | When                                                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **In progress** | The RC branch is cut                                                                                                          |
| **AI testing**  | The RC branch is pushed                                                                                                       |
| **In review**   | The RC pull request is ready; `sync-pr-review` makes the move when the ticket is in AI testing with no Human testing to go by |
| **Done**        | The RC is merged with a merge commit, and the release branch is merged back into the working branch with another              |

Merge the synchronization pull request with `gh pr merge <N> --merge`. Name the method: the GitHub button keeps the last one used, and a rebase or a squash of identical trees merges nothing, although
GitHub shows the pull request as merged. The Done guard ignores such a pull request, and requires exactly one whose merge commit has two parents and carries the release commit. The `sync-review` check
skips that pull request once it is merged, and its notice says why: its head is the release branch, which names no ticket and delivers none.

An RC branch carries no ticket number, so it counts only for the ticket it is tied to: the one its pull request into the release branch names (title and `Closes` line), or, while it has no pull
request, the one its own commits name (`chore(#42): release v1.0.0`; commits that the working or the release branch already has do not count, nor do the tickets of the pull requests merged into the RC
branch itself, whose late fixes belong to their own tickets). Several RC branches can sit on origin at once, and an RC branch never stands in for the branch of another ticket. An RC branch tied to the
ticket among others (a title and a `Closes` line that disagree, commits of two tickets), or whose pull requests GitHub does not return, refuses the move when the ticket has no other branch. When
several release pull requests close the ticket (two open at once, or two merged in the same second), the one whose title names it is used; two that both name it still refuse.

When the ticket did not move in time, the RC branch is already deleted: there is nothing left to push, and no pull request can be open. The guards of AI testing and In review then accept its RC pull
request **verified merged into the release branch**: a pull request of this repository whose merge commit has two parents, keeps the RC head and its tree, names the ticket and is on the release
branch, with no pull request of the ticket still open. A checkout that holds other work, a GitHub answer that fails or is malformed, and any ambiguity refuse as before. Human testing keeps asking for
an open draft, so on the Team route a late release ticket needs the `nature:internal` label, which is yours to add.

### Work is recognised by its content

A rebase gives the same work new commit ids, and a squash lands a ticket as one new commit. A check that asks whether a commit is an ancestor of a branch then reads rebased or squashed work as
missing: a release shipped, a ticket merged into a line and rebased onto the working branch, a line synchronized with `sync rebase`. Every check that compares what one branch has with what another
lacks therefore reads **content**, with ancestry first because it is exact and free:

- **Commits** are compared by patch identity (`git cherry`, `git rev-list --cherry-pick`), which a rebase and a cherry-pick keep.
- **A ticket** is on a branch when each of its merged pull requests, into any base (a line included), is: by ancestry, by patch identity of its merge commit, by GitHub's own ancestry for a commit this
  clone cannot fetch, or by the patch of its merged content among what the branch committed since the merge.

The checks that use it:

| Check                                                    | What it asks                                                                                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Release ticket, AI testing and In review                 | The release merge commit is on the release branch, or every commit it brought in has a patch-equivalent there (GitHub's comparison first) |
| Release ticket, Done (the synchronization)               | The same for the merge of the release branch into the working branch                                                                      |
| The ticket an RC branch belongs to, with no pull request | The commits no base has, by id or by content, name the ticket, less the tickets of the pull requests merged into the RC branch            |
| Pushed-commits guard, AI testing                         | The head stays exact (the local CI gate checks that commit); the diagnosis tells a rewritten branch from one origin has moved past        |

The pushed-commits guard says `git push --force-with-lease=<branch>:<origin commit>` instead of "integrate origin first" when every commit of origin's copy is on the checkout under other ids: the
branch was rebased here, and integrating origin would duplicate each of those commits. The lease is pinned to the commit the guard saw, so nobody else's push is lost.

Two read-only commands show the result, and no agent permission is asked for them:

```bash
# Is the work of ticket 42 on the working branch (or on the branch named)? Exit 0 present, 1 absent, 2 cannot be told
.claude/skills/sf-workflow/workflow-cli.sh work-present 42
.claude/skills/sf-workflow/workflow-cli.sh work-present 42 release/1.6
# How many commits of the line before does this line lack, by content and by commit id?
.claude/skills/sf-workflow/workflow-cli.sh content-behind release/1.6 release/1.5
```

An answer is yes, no or cannot-tell, and a guard refuses on the last two. A shallow clone is deepened (`--shallow-since` the oldest merge, else `--unshallow`) and refused when it cannot be. Three
limits hold: a rebase whose conflict was resolved by hand changes the patch and reads absent; a squash that delivers several tickets matches only the tickets its pull request resolves (one
`Resolves #<ticket>` line each); and a GitHub comparison that does not answer stays a refusal.

The merged pull requests are read from the repository, up to 1,000: a list that is full may not hold the one of the ticket, and reads as cannot-tell, never as "none". A caller that has read them
already, as `sf workflow line move` does with `ticket-facts`, hands them over with `--merged-from <file>` (the `mergedPullRequests` of that command), and none is listed again.

### The pull-request-ready gate

A pull request opened for review (`create-pr` without `--draft`), marked ready (`ready-pr`) and a ticket moved to **Human testing** need **the check the placement runs** green on the exact head commit
of the pull request. A draft still opens early and waits for it. Where that check runs is `ci.placement.prReady` of `.saasfoundry.json` (`sf ci placement` shows it, [`sf ci`](/cli/sf-ci#placement)
sets it), and the gate reads it, so the rule and the refusal always name the check the project actually runs. The command keeps its name, `local-ci-gate`.

| `ci.placement.prReady`                                                    | The gate reads                                          | A status or a check counts when                                                | A refusal names                                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `local`, or nothing recorded                                              | The local statuses (below)                              | It was published from this computer, or from the target `ci.overflow` declares | The placement and `molten ci run <branch>`, or the project's suite       |
| A machine an executor drives (`via` absent, or `executor`)                | The same statuses                                       | The executor published it from that machine (`ran on <label>`)                 | The machine and the command that runs the jobs there                     |
| `github`, or a machine registered as a self-hosted runner (`via: runner`) | The required status checks of the base branch on GitHub | GitHub reports it green for the exact head, and a run that validated it        | The placement, the check and `gh workflow run <workflow> --ref <branch>` |

**The workflow of GitHub follows the same placement.** The workflow the harness generates (`.github/workflows/test.yml`) carries only the validation that the placement puts on GitHub, and
`sf ci generate` writes it ([Definitions](/cli/sf-ci#definitions)). With the check on this computer or on a machine an executor drives, GitHub runs none of it and the job `CI / Local statuses` waits
for the statuses the gate reads; with `github`, or a machine registered as a self-hosted runner, GitHub validates and the gate reads its required checks. A check is never in both places, and a pull
request from a fork is always validated on GitHub-hosted runners.

**The gate asks the reader of the placement, not the manifest alone.** The manifest keeps the value that was recorded, and the reader (`sf ci placement --json`) is the one that applies the constraints
of the CI to it. The script runs that command whenever `.saasfoundry.json` has a `ci` block (with none, the check runs where it ran before the placement existed, and nothing is asked). While the
reader reports that the recorded placement of the check no longer holds against the constraints (a machine that stopped being trusted, a check that no resource can take: a `state` issue of
`sf ci placement` about `ci.placement.prReady`), the gate refuses, names what the reader says and how to fix it, and reads no status and no check: it does not guess where the check was meant to run. A
`state` issue about another kind of work, or about the pull requests of a fork (`ci.placement.forkPullRequests`, which the gate never serves), does not stop it.

```text
✗ The pull-request-ready check cannot be checked on 3f2a9c1e (feature/42-work, PR #123): the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.
    ci.placement.prReady is "mac-mini", which a constraint refuses (secrets-trusted: this work needs secrets, and mac-mini is not trusted): the pull-request-ready check runs on github.
      Set ci.placement.prReady to github in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.
  Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run.
```

A `prReady` that cannot be used (not a string, not a declared resource, a machine that does not hold, a `ci` or `ci.placement` that is not an object) falls back to this computer with one warning line,
and `sf ci placement` says why. A project that records nothing runs as it did before the placement existed: the statuses of this computer, every line the gate printed unchanged.
`--skip-local-ci "<reason>"` skips the placed gate whatever its mode, is recorded on the pull request, and stays the developer's to apply.

**The gate fails closed when the reader cannot be asked.** No CLI found, a command that fails, an answer the gate does not know: the local statuses are the weaker evidence, since any checkout can
publish them, so the gate falls back to them only when the manifest itself puts the check on this computer (`ci.placement.prReady`, else `ci.policy.resource`, is `local` or absent), with one warning
line. Anything else (GitHub, a machine, a value that is not a name) is refused, and the refusal names where the manifest puts the check and how to make the CLI readable.

```text
✗ The pull-request-ready check cannot be checked on 3f2a9c1e (feature/42-work, PR #123): .saasfoundry.json puts it on github (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.
    sf ci placement --json failed
  The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer.
  Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout.
  Or place the check on this computer: sf ci policy set fixed local.
```

**A pull request from a fork never reaches the gate.** Its code comes from outside the project, so it never runs on this computer or on a machine lent to the CI, whatever `ci.placement.prReady` says:
a delivery pull request comes from this repository, and `ready-pr`, `draft-pr` and `local-ci-gate` stop on one (`delivery PR must come from this repository`) before they read any status or any check.
No evidence published from this computer or from a lent machine is read for it.

**The agent instructions say what the gate reads.** The AI testing status (`3-ai-testing.md` under Solo, `4-ai-testing.md` under Team) holds the two steps of that check between the markers
`<!-- saasfoundry:ci-rules:start -->` and `<!-- saasfoundry:ci-rules:end -->`, and `sf agents refresh` writes them for the recorded placement, in the project's copy
(`.claude/skills/sf-workflow/statuses/`) and in the shared one (`.agents/skills/sf-workflow/statuses/`).

| `ci.placement.prReady`                                    | The steps tell the agent to                                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local`, or nothing recorded                              | Run the local pipeline and publish the local statuses: the text the template ships, byte for byte                                                                            |
| A machine an executor drives                              | Do the same, and say first that only a status that ran there counts (`ran on <label>`)                                                                                       |
| `github`, or a machine registered as a runner             | **Wait for the pull-request-ready check on GitHub**, run no local pipeline for it and publish no status; start a run that validates the head, then watch it (`gh run watch`) |
| A recorded placement that no longer holds (`state` issue) | Run nothing in its place and tell the developer: the gate refuses every head until `sf ci placement` reports no `state` issue                                                |

The steps for a check on GitHub also say that the `pull_request` run of a draft does not count, so the run to wait for is one started with `gh workflow run <workflow> --ref <branch>`, that a pull
request from a fork always runs on GitHub-hosted runners, and that the gate fails closed when the placement cannot be read unless `.saasfoundry.json` puts the check on this computer. A placement that
cannot be used is said so, and the check is treated as placed on this computer, which is what the gate does. When the agent's tests while coding are not on this computer (`ci.placement.agentTests`),
the steps name where they run. Only the label of a declared resource is written into the text, never another value of the manifest.

`sf ci policy set` says which documents a refresh updates once the placement is recorded (`instructionsStale` in its `--json`). A document without the markers, such as a copy an older release wrote,
is left as it is and reported when the placement is not the default one: `sf update` brings the markers. Whatever is placed, the step before them sends the full runs of a delegated agent through
`sf ci queue run --ticket <n> --`.

#### The local statuses

Placed on this computer, or on a machine an executor drives, the statuses come from one of three sources, in this order, and the refusal names the one that applies and the command to run:

1. **The manifest**: `workflow.localCi.requiredStatuses`, written by `sf workflow set-local-ci`. It always wins. An empty list (`--none`) is a deliberate "this project has no local CI": the gate
   prints a notice and checks nothing.
2. **A Molten pipeline**: with the key absent, `.molten/project.json` declares at least one job in `ci.jobs` and `"ci": { "statuses": "github" }`. Each job `<name>` publishes the status
   `local-<name>`, and every one is required. `molten ci run <branch>` publishes them. A pipeline file that cannot be read is a refusal, never a fallback.
3. **Neither**: the status `AI testing / Local CI`, which the agent publishes with `workflow-cli.sh ai-status 42 "Local CI" success "<what ran>"` once the project's own suite (`npm test`,
   `npm run test:pre-push`) is green on the pushed commit. The draft pull request must exist to carry it.

```bash
# The same check, on its own: reads the head commit of the ticket's open pull request, changes nothing
.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42
# A recorded list, or a deliberate "no local CI"
sf workflow set-local-ci --from-molten
sf workflow set-local-ci --none
```

`update-status 42 "Human testing"` runs the gate after its pull request checks, on the draft pull request it matched, from any checkout, and fails closed: a pull request, a commit or statuses that
cannot be read refuse. `--skip-local-ci "<reason>"` (after the ticket, on `update-status`) is the only hatch, recorded on the pull request, and it is yours to apply: the refusal sends an agent back to
you, and the [guard hook](/guide/workflow-system#who-applies-a-hatch) refuses an agent that passes the flag. The same transition to **AI testing** is guarded by the pushed-commits guard: the ticket's
tracked changes must be committed and its commits on `origin`, or the move is refused with the command to run.

#### The required checks on GitHub

Placed on GitHub, or on a machine registered as a self-hosted runner, the gate reads what GitHub itself requires of the pull request, for the exact head commit, and the local statuses are not read at
all (`workflow.localCi.requiredStatuses` is ignored, not cleared):

- **Which checks.** The required status checks of the **base branch of the pull request**, from its rulesets and from classic branch protection. A base branch that requires none is refused: GitHub
  would merge a pull request with no verdict. A read that fails is a refusal too.
- **What counts.** What GitHub's own merge protection accepts, and nothing more. A check bound to an app (the `integration_id` of the ruleset) is satisfied only by a check run of that app: a commit
  status of the same name publishes nothing, so a token that can write statuses cannot make the gate green. Only `success` is green, the most recent verdict of a name decides (a run that is `queued`
  has not started, and is the newest), `queued` and `in_progress` are pending, and anything else is red.
- **A check bound to no app.** GitHub accepts a commit status for it, and any token can post one. The gate refuses a status posted by the account that runs it (an agent holding the same token could
  have published it) and one it cannot tell from such a status (that account cannot be read), and says to bind the check to the app that runs it in the ruleset of the base branch. A status of another
  account counts, as GitHub merges it, with a warning that names the same change: only a check run of the bound app then counts, and no status can stand in for it.
- **A draft run does not count.** The workflows of the harness defer the validation while a pull request is a draft, and their required gate goes green having validated nothing. While the pull request
  is a draft, or does not exist yet (`create-pr` without `--draft`), a GitHub Actions run of the `pull_request` or `pull_request_target` event is ignored, and a run that validated the head counts
  (`workflow_dispatch`, `push`). The refusal then says `only a draft run, which defers the validation` and names the workflow to run. A check run is one of GitHub Actions when a workflow run is linked
  to its check suite: the gate holds no number of the Actions app, which GitHub Enterprise Server numbers differently.
- **Nor does a run from before the pull request was ready.** That draft run stays the latest green one until the run that taking the pull request out of draft starts has reported (the workflow listens
  to `ready_for_review`). Once the pull request is ready, the gate counts the runs of those events that were created after the last time it was taken out of draft, and the refusal says
  `only a run from before the pull request was ready, which defers the validation`: wait for the run that taking it out of draft started, which counts once it is green. A pull request that was never a
  draft has no such time, and every one of its runs counts.
- **A lent machine that refuses.** A machine registered as a runner that commits to a window, a load or a disk makes the workflow refuse a run it does not allow
  ([`sf ci`](/cli/sf-ci#the-commitment-of-a-lent-machine)). The gate then finds `CI / Required gate` red, which is what keeps the pull request blocked: only `success` is green, and the check
  `CI / Commitment`, published with the conclusion `action_required`, is not a required check and is not read. The refusal is neither a pass nor a skip: re-run the failed jobs of the run once the
  machine allows it, then retry.

```text
✓ Pull-request-ready check green on 3f2a9c1e (placed on github): 1 check(s) required by develop
  where each ran, as GitHub reports it:
    CI / Required gate: GitHub Actions run 50527428052 (workflow_dispatch, .github/workflows/test.yml)
```

```text
✗ The pull-request-ready check is not green on 3f2a9c1e (feature/42-work, PR #123):
    CI / Required gate: only a draft run, which defers the validation
  Placed on: github (ci.placement.prReady; sf ci placement shows it).
  Required checks: 1 check(s) required by develop (rulesets and branch protection).
  Run: gh workflow run test.yml --ref feature/42-work   (the full validation of this exact commit), then retry.
```

The provenance shown here comes from GitHub (the app, the run, the event), not from text a publisher chose. The workflow file comes from the run that produced the check; with no run yet, the refusal
lists the workflows of `.github/workflows` that declare `workflow_dispatch`. Whatever the answer, a red, a pending and an unreadable check refuse.

#### Statuses from a remote run

The gate reads the statuses of the head commit by name and state, wherever the job ran. A project that lets its CI jobs overflow when its own computer is loaded (`ci.overflow` in `.saasfoundry.json`,
written `{ "to": "github", "when": "loaded" }`) passes it with statuses published from a run of **the same commit** on that target, exactly like statuses published here, on three conditions:

- **A status only for a job that ran.** The executor publishes `local-<job>` when that job ran on this commit, and never on its behalf: a job that did not run stays `missing`, and the gate refuses it.
  It is a commit status that counts: a GitHub check run (the result of a workflow job) is not a commit status, and the gate does not read it in this mode.
- **A description that says where.** The description of the status starts with `ran on <where>`, then whatever the executor adds (`ran on github (run 42)`). `<where>` is the first word after it
  (letters and digits, joined by `_` or `-`), compared without regard to case. Any other description, or none, reads as a status published from this computer.
- **The gate shows it, and checks it against the placement.** After the green line, one line per required status says where it ran, as its publisher states it (not verified). A green status that says
  it ran where the placement does not allow is refused, naming what it says and what the placement allows: placed on this computer, a status may say nothing (this computer) or name the overflow target
  of `ci.overflow`; placed on a machine an executor drives, only that machine. A description can only refuse, never open the gate: a status that is red or pending stays so whatever it says, and one
  that states nothing is no more than a status from this computer.

```text
✓ Local CI green on 3f2a9c1e: 2 job(s) of .molten/project.json (local-<job>; workflow.localCi.requiredStatuses is not set)
  where each ran, as its publisher states (not verified):
    local-unit: ran on github (run 42)
    local-lint: this computer (not stated)
```

```text
✗ The project's local CI is not green on 3f2a9c1e (feature/42-work, PR #123):
    local-unit: success, ran on github (run 42), which the placement does not allow
  Required statuses: 2 job(s) of .molten/project.json (local-<job>; workflow.localCi.requiredStatuses is not set).
  Placed on: this computer, and ci.overflow declares no usable target (ci.placement.prReady; sf ci placement shows it).
  Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow.
  Run: molten ci run feature/42-work   (or `molten ci run` in the worktree that holds it), then retry.
```

The description is text from a remote process, so only its printable ASCII is shown: control characters, accents, and the characters that reorder or hide text are removed. A status whose state cannot
be read is listed as `unreadable`. `ci.overflow` accepts `github` (lowercase) or the label of a machine that `ci.resources.machines` declares (`{ "to": "mac-mini", "when": "loaded" }`): any other
target, `local` included, is reported by `sf ci placement` and `sf workflow validate`, and the jobs stay on this computer. Absent, nothing overflows and every job stays here. Where each kind of CI
work runs, apart from the overflow, is `ci.placement`: see [`sf ci`](/cli/sf-ci#placement).

## Routing from `sf-workflow`

`workflow-cli.sh` is the tool-independent entry point:

```bash
.claude/skills/sf-workflow/workflow-cli.sh status 42
.claude/skills/sf-workflow/workflow-cli.sh retag 42 complex
.claude/skills/sf-workflow/workflow-cli.sh create-subtask 42 "Backend API"
```

It reads the configured workflow tool and delegates to the GitHub adapter while preserving transition guards.

## Complete Team route

```bash
CLI=.claude/skills/sf-workflow/workflow-cli.sh

# Scope and approve the intent
$CLI retag 42 medium
$CLI update-status 42 "Ready"

# Implement
$CLI update-status 42 "In progress"
$CLI create-subtask 42 "Backend API"
git commit -m "feat(#SUB-1): add backend API" && git push
$CLI update-status <SUB-1> "Done"

# Automated validation (the work is committed and pushed: the pushed-commits guard checks it)
$CLI update-status 42 "AI testing"
$CLI create-pr 42 --draft
npm run test:pre-push # or: molten ci run <branch>, when .molten/project.json declares at least one job in ci.jobs
$CLI ai-status 42 "Local CI" success "npm run test:pre-push green on <sha>" # only when no list is recorded and no Molten pipeline publishes to GitHub

# Functional feature testing on the draft PR (the local CI guard reads its head commit)
$CLI update-status 42 "Human testing"

# Code review: the developer clicks Ready for review (ready-pr is the agent's only without Human testing)
$CLI update-status 42 "In review"

# After approval, green CI, and merge
$CLI list-incomplete-children 42
$CLI update-status 42 "Done"
```

**Human testing** is functional feature testing on the draft PR. **In review** is code review on the same PR after it is marked ready. Those are different human gates.

## Solo route

Solo removes `Ready` and the separate `Human testing` status:

```text
Backlog → In progress → AI testing → In review → Done
```

After automated testing, PR review is the human gate. The developer can still run manual tests when the change warrants them; push protection, CI, review, and merge requirements remain active.

## Native sub-issues

`create-subtask` (through `workflow-cli.sh`) creates the issue and establishes the native `addSubIssue` relationship. That relationship powers Epic roll-up and the parent `Done` guard. A title prefix,
body reference, or Markdown checkbox is not a substitute.

`list-incomplete-children` follows those native relationships and checks each child's Projects V2 status. An issue being closed does not prove that its board status is `Done`.

The first child entering `In progress` brings its Epic there through the statuses `workflow.statuses` declares: through `Ready` on the Team board, straight from `Backlog` on Solo. A manifest that
lists no statuses assumes the Team set; when the board then refuses `Ready`, the Epic still reaches `In progress` and the CLI prints a notice asking you to declare the board's statuses.

## Troubleshooting

- **Transition refused**: compare the board options with `workflow.statuses`.
- **Child missing from the guard**: restore the native sub-issue relationship; use `create-subtask` instead of raw issue creation.
- **Wrong complexity**: inspect with `get-complexity`, then replace it with `set-complexity`.
- **PR command fails**: check `workflow.prTargetBranch`, the remote feature branch, and ticket number in the branch convention.
- **Human testing confused with review**: keep the PR in draft for feature testing and mark it ready only for `In review`.

## Pull request commands: the code host, not the board

`create-pr`, `ready-pr`, `draft-pr` and `local-ci-gate` act on a pull request. They read git, the `gh` CLI and `.saasfoundry.json`, and never the board, so they live in the workflow skill, in
`.claude/skills/sf-workflow/github-pr-cli.sh`, and work **whatever tool holds the tickets**: GitHub Projects, another adapter, or none (`workflow.tool: none`). What they need is the code on GitHub: an
`origin` on `github.com`, or on the host `GH_HOST` names for a GitHub Enterprise Server. `workflow-cli.sh` routes the four commands to that script, `github-projects-cli.sh` keeps them as shims that
forward to it (so a permission, a document or a habit that names the old path still works), and the commands behave the same as they did on a GitHub Projects project: the same checks (the head
verified on origin, the delegated-worktree refusal, the provenance of the local CI statuses, the placement of the ready check) moved with the code.

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-pr 42 --draft          # the usual way: guards, then the script
.claude/skills/sf-workflow/github-pr-cli.sh help                          # what the script answers on its own
```

What changes with the tool:

| The project                                                          | `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate`                                                                                                                                                                                                 | The board steps (`update-status`, `get-labels`, …) |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| GitHub Projects                                                      | As before, with the same exit codes: the Epic check, the line a ticket's pull request targets and the release milestone gate are read from the board, and an adapter that is not installed (exit `1`) or whose contract cannot be read (`2`) refuses | As before                                          |
| Another tool whose adapter declares its contract                     | Run; the Epic check, the line and the release milestone gate are read through the adapter, and refused naming the command when it does not declare `get-issue-type`                                                                                  | As the adapter declares them                       |
| Another tool whose adapter declares no contract                      | Run, with a notice on stderr that names each step it left out (the Epic check, the line for `create-pr`, the release milestone gate for `ready-pr`): the pull request targets the PR target (or the `--base` you give)                               | Refused with exit `2`, as before                   |
| Another tool whose contract cannot be read, or that is not installed | Refused, as before: exit `2` for a contract that cannot be read, `1` for no adapter. A guard that cannot read is never skipped                                                                                                                       | Refused the same way                               |
| `workflow.tool: none`                                                | Run, with nothing to say about a board                                                                                                                                                                                                               | There are none                                     |

The installer deposits the script with the workflow skill, which a project with `workflow.tool: none` does not get by itself: where the skill is installed, the commands run for it as the table says.

A project that edited its own `github-projects-cli.sh` keeps that copy as it is: `sf update` writes the new one next to it (`github-projects-cli.sh.saasfoundry.new`). The four commands in the copy you
edited are still there, but `workflow-cli.sh` no longer routes to them: it runs `github-pr-cli.sh`, so an edit to a pull request command has no effect until you carry it over to that script.

A project whose code is not on GitHub is refused with exit `2` and the name of its host, and nothing is sent to GitHub. The same rule decides where `sf workflow line sync` and `sf status` read the
open pull requests of a project: from `gh` when the code is on GitHub, whatever tool holds the tickets, so a project whose tickets are in Jira keeps its ticket branches on their line.

The guards that stop a delegated agent hold for the three scripts. `ready-pr`, and `--skip-local-ci` on any command, are refused for a delegated agent whether it calls `workflow-cli.sh`,
`github-pr-cli.sh` or the shim in `github-projects-cli.sh`: the hook reads the name of each script, and each script refuses in a delegated worktree by itself. `sf update` deposits the script with the
rest of the workflow skill, and refreshes `github-projects-cli.sh` to its shims; no migration is needed, since nothing that a project had is renamed or removed.

## The adapter contract

A board adapter declares what it implements, so that the workflow scripts never have to guess it. `github-projects-cli.sh capabilities --json` prints the declaration; it answers locally, without `gh`,
a manifest or a network:

```json
{
  "contract": 1,
  "commands": ["status", "update-status", "get-labels", "get-issue-type", "get-parent", "list-incomplete-children"],
  "optional": { "ticket": ["create-ticket", "…"], "complexity": ["set-complexity", "get-complexity"], "milestone": ["milestone"], "ui": ["set-ui", "…"], "pull-request": ["create-pr", "…"] }
}
```

- `contract` is the version of the declaration; `workflow-cli.sh` reads one version and refuses another.
- `commands` is the core: the commands a guard or a rule of the workflow scripts reads through (`status`, `get-labels`, `get-issue-type`, `get-parent`, `list-incomplete-children`) and the one that
  moves a ticket (`update-status`).
- `optional` lists every other command an adapter implements, grouped by capability: the tickets (`create-ticket`, `get-ticket`, `comment`, …), the complexity label, the hierarchy (`link-subtask`),
  the SRS inspection, milestones, the ui marker, labels created on demand, issue types and the pull request layer.

`workflow-cli.sh` reads it once per run and tells two things apart that used to look alike. An adapter that lacks a command answered `Unknown command` with exit `1`, the exit code of a failed read,
and the guards let a failed read through so that being offline never blocks a move: on a tool without `get-labels`, the SRS and complexity guards were simply absent. Now:

- an adapter that declares no contract, or a contract of another version or shape, is **refused as a whole, with exit `2`**, naming the tool and what is wrong. Nothing is sent to it and no guard reads
  through it. "Declares no contract" means no `capabilities` command (it exits non-zero, or prints nothing); an adapter that answers it with something that is no contract (text that is not JSON,
  another version, a shape the script cannot read) is refused too, whatever the tool;
- an adapter that declares its contract but lacks a **core** command is refused **command by command**, with exit `2`, naming the missing command: a move of a ticket that a guard of it would have read
  through that command is refused (`The 'acme' adapter does not declare 'get-labels', which update-status reads through`), and a plain read such as `status` that does not read it keeps answering. A
  guard is never skipped because a command is missing: the move stops instead. The same goes for the base of a ticket, which is found through its labels: without `get-labels`, `base-branch` and
  `create-pr` (unless you give `--base`) are refused rather than aimed at the working branch, and `ticket-facts` without `get-ticket` says that the tool cannot, rather than that a read failed;
- a command the adapter does not declare (a ticket command, a milestone, a label, a ui marker, a pull request command) exits `2` for that command alone and says that the adapter does not implement it
  (`The 'linear' adapter does not implement milestones yet`);
- a command the adapter declares and that fails, because you are offline or the API answered an error, behaves as before: the interactive guards let it through, the privileged paths refuse. The
  [UI mockup gate](/guide/workflow-system#the-ui-mockup-gate) is the exception: it refuses the move to the review when the labels cannot be read;
- a command the adapter declares and that it **refuses to answer** (exit `2`: the project is not set up as it needs, a mapping that does not hold for example) stops the move, or the pull request
  command, and gives the reason. It would refuse every time, so letting it through would switch the guard off. The same goes for the milestone of a ticket (`milestone of`): `base-branch`, `create-pr`,
  `ticket-facts` and the move to Done of a ticket merged into a line stop. Only `create-subtask` goes on when the milestone of the parent is refused: the child is created without one, and a notice
  says so;
- a ticket labelled `ui` is refused on its way to the review when the adapter keeps no mockup validation, since nothing can say that a mockup was validated;
- `workflow.tool: none` has no adapter and nothing to declare, so the git-only commands keep answering.

**Growing the core.** A command added for a new feature is a capability, not core: declare it under `optional` and ask for it where it is sent, with no version change. A command a guard or a rule
starts reading through joins the core and the list that each command passes to `require_adapter_commands`, and the adapters of the repository declare it in the same change; an adapter left behind is
refused for those commands only, naming the command, until `sf update` refreshes it. The version is bumped (here and in every adapter) only for a change an older reader cannot survive: a renamed key,
another shape, a command that means something else. It is never bumped to add a command, or a project refreshed in part would be wedged. The same rule is in `.claude/docs/exit-codes.md`.

The exit codes are in `.claude/docs/exit-codes.md` (the "Board adapters" section).

### A ticket moved outside the workflow

On some boards anyone can drag a ticket, or an automation can move it, and no guard sees it. An adapter that keeps the last guarded move beside the ticket reports the difference (`drift` in
`status --json`), and the workflow scripts act on it. No adapter that you can select today does: the GitHub Projects adapter does not report it, and nothing changes for a project that uses it.

- `workflow-cli.sh status` and `next` warn, with both statuses and the date of the last guarded move, and name two ways out. To keep the status, run
  `workflow-cli.sh update-status <ticket> "<that status>"`. To go back, move the ticket back on the board, or run the same command with its last guarded status. When the board offers no transition to
  a status, take the ticket to one it does offer, such as the first of the workflow, and follow the workflow from there.
- A guard that depends on where the ticket comes from judges the move from the last guarded status, not from the one the board shows. A ticket dragged from AI testing to In review still needs what
  that move needs, and a spike dragged out of In progress still needs its decision. A ticket dragged to AI testing needs what a move from there needs as well, and a spike dragged to In progress needs
  a decision to leave it: if the drag was a mistake, move it back on the board itself.
- A ticket that has no guarded move on record, for example one made by hand on the board, is judged from the status it is at, so that you can adopt it. Its first `update-status` records that status,
  and no guard saw how the ticket got there. In a workflow with Human testing, taking such a ticket to In review or Done needs what a move from AI testing needs (its `nature:*` label), or an earlier
  status recorded first: the message names the command.
- The sync of a pull request, which nobody watches, refuses with exit `2` and changes no ticket, even when the ticket is already in Done. It names the command to run by hand: its own move when the
  ticket was ready for it, else the status to take the ticket back to.
- A status that could not be read is a failure, never an empty status.

The record detects accidents and automations. Whoever can edit the ticket can edit the record, so it is no protection against a person who wants to forge a move.

::: warning A project refreshed in part

A `github-projects` adapter that predates the contract (a copy you edited, kept next to its `.saasfoundry.new` sidecar) has no `capabilities` command. It keeps working: `workflow-cli.sh` takes it to
implement what it asked of it before the contract, and says so once per run on stderr. `sf status` warns about it. Run `sf update` and merge the sidecar to clear both. This is the only adapter let
through without a declaration: any other one that declares none is refused as a whole, and `sf status` reports it as a failure. An adapter that has the command and prints something that is no contract
is not this case: it claimed a contract, so both the script and `sf status` refuse it.

`sf status` also fails, instead of warning, a project whose adapter lacks a command that every move of a ticket reads (`update-status`, `status` or `get-labels`): no ticket can move. A command that
only some moves read (`get-issue-type`, `get-parent`, `list-incomplete-children`) stays a warning, since the other moves work.

:::

## Spikes: the `sf-spike` type

A spike is an idea to explore. It ends on the developer's decision (go, answered, park or drop) and has no branch and no pull request. It is the fifth issue type of `workflow.issueTypes`, next to
`sf-epic`, `sf-story`, `sf-task` and `sf-issue`, and `ensure-issue-types` creates it as it creates the four others: once for the whole organisation, with the `admin:org` scope.

- `workflow-cli.sh create-ticket spike "<title>"` opens one in Backlog. It needs no SRS page, since a spike is where one comes from, and no complexity label. Nothing is created while the project does
  not declare `sf-spike` or the organisation does not have the type.
- `update-status` never moves a spike to AI testing, Human testing, In review or Done, and does not move it out of In progress. The refusal names the decision command,
  `workflow-cli.sh decide <ticket> <go|answered|park|drop>` ([below](#the-decision)).
- `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate` and `bootstrap` refuse a spike. A spike takes no child (`create-subtask`, `link-subtask`) and is no delivery parent of a `nature:bundled-pr`
  child.
- `next` on a spike that is In progress names the decision instead of a status.
- On an SRS project the ticket is commented `srs-exempt: spike`, so that a spike retyped later still says why it has no SRS page.

`sf update` brings the type to a project generated before it: it adds the entry to `workflow.issueTypes`, and offers to create the type in the organisation (see
[Spikes in an existing project](/cli/sf-update#spikes-in-an-existing-project)). Until then the project keeps working unchanged: a ticket typed `sf-spike` there is asked for a complexity label like any
other, and is still kept out of testing and review. A project with no `issueTypes` gets no entry, since its tickets have no type: to open spikes there, declare the five types in `.saasfoundry.json`,
then run `github-projects-cli.sh ensure-issue-types`.

**What every board adapter owes a spike**, as for the four other types:

- map the logical `sf-spike` to a type of the tool, using an existing Spike type when the tool or the project has one, else one it creates or one the manifest declares;
- return `sf-spike` from `get-issue-type` for such a ticket: the guards read the type through it;
- have `create-ticket spike` give the ticket that type, and create nothing when it cannot;
- declare the whole life of a spike: `get-ticket`, `comment`, `get-issue-type`, `update-status`, `create-ticket`, `close-ticket`, `find-tickets` and `list-incomplete-children`. On a board that lacks
  one, a spike could enter In progress and never leave it. So every spike command is refused there before anything is sent, the message names what is missing, and `update-status` keeps a spike out of
  In progress; one that is already there can go back to Backlog. A recorded decision still stands there: a dropped or answered spike is not reopened. On GitHub, it means that the adapter is older than
  the workflow script: run `sf update` (it keeps a copy you edited, and writes the new one next to it as `<file>.saasfoundry.new`, to merge);
- hold its brainstorm record: `comment` posts a comment, and `get-ticket --json` returns every comment of the ticket, oldest first, with its text as it was posted (the line breaks and the `##` and
  `###` headings included), and fails rather than leave some out. A board that gives some texts back written another way declares `normal-text <file>`, which prints a text as it would come back,
  without a call: an interrupted command recognises its own text through it. That form is never posted, but the sections an update leaves out are carried over as the board gave them back;
- say who wrote each comment, in the `authorAssociation` field of `get-ticket --json`: `OWNER`, `MEMBER` or `COLLABORATOR` for an author whose revisions count, `NONE` for any other. When everybody who
  can comment is trusted, the adapter says `MEMBER`. A revision whose author is missing is neither trusted nor left out: the command stops with exit 2 and names the adapter. An adapter that knows who
  edited a comment last adds `editedByOther: true` to one that a trusted author wrote and another account edited: the command stops there too, and names the comment;
- exit 2 from `comment` when it refuses a text before sending anything, for example one longer than the tool takes (65,536 characters on GitHub);
- carry out its decision: `close-ticket <ticket> --reason <completed|not-planned>` closes the ticket with that reason and reads it back, does nothing on one already closed with it, and fails on one
  closed with another. `find-tickets` finds the ticket a `go` created, by a line of its text;
- let it be found and revived: `find-tickets --type sf-spike --state all` lists every ticket of that type, open or closed, whoever opened it, as `{complete, tickets: [{number}]}`. It says
  `complete: false` when it did not reach the end, and fails for a type it does not know. `update-status <ticket> "In progress"` reopens a closed ticket, and `get-ticket --json` then answers
  `state: OPEN` with that status;
- let a ticket become one: `list-children <ticket>` lists every child whatever its status, `get-issue-type` exits 3 for a ticket that has no type, and `assign-type <ticket> sf-spike` is refused
  outside a creation and a conversion.

### An idea opens a spike first

The instructions of every project tell its agents what to do when you bring up an idea: something new the project may gain, such as a feature, a process change or a module, that no ticket or SRS page
holds yet. The agent searches the spikes before it drafts, plans or codes anything. When one matches, it offers to take it up again. When none does, it opens a spike and records there what was said.
It never drafts an SRS for an idea that has no spike or drafting ticket.

| What you say                                                   | What the agent does                               |
| -------------------------------------------------------------- | ------------------------------------------------- |
| An idea, even worded as a request ("add…", "we need…")         | Searches the spikes, then offers one or opens it  |
| A bug, or upkeep that changes no behaviour                     | Creates its ticket directly, with no spike        |
| A question                                                     | Answers it                                        |
| A detail of the ticket in hand                                 | Keeps it on that ticket                           |
| A change to a feature the SRS holds, or a new version of it    | Goes to its SRS pages                             |
| An idea, in a project or a ticket tool with no `sf-spike` type | Says so and asks you: set it up, or go on without |
| Something it cannot place                                      | Asks you                                          |

This is a rule the agent reads, not a check of a command: no script can tell an idea from a page written from existing code or notes, so `sf srs write` does not ask for a ticket. The commands of the
[drafting lifecycle](/srs/lifecycle) do need one.

### The brainstorm record

A spike is worth what is left of its discussion. Each one carries a record with eight sections: Problem, For whom, Options, Ruled out (with why), Open questions, Size, Links, Decision.
`create-ticket spike` posts it empty, and the agent updates it at each exchange, so that a later session, on another machine or with another agent, resumes from the ticket number alone.

| Command                                                                      | What it does                                                                                        |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `workflow-cli.sh spike show <ticket>`                                        | Prints the current revision, then the list of revisions and the token the next update needs         |
| `workflow-cli.sh spike show <ticket> --revision <n>`                         | Prints an earlier revision                                                                          |
| `workflow-cli.sh spike record <ticket> --from <token> --body-file <file\|->` | Posts the next revision: the sections of the file replace those of the current one, the others stay |
| `workflow-cli.sh spike record <ticket> --empty`                              | Posts the empty record on a spike that has none, for example after a creation that failed half-way  |

- **A revision is a comment** on the ticket, headed `## Brainstorm`. An update posts a new one and edits nothing, so the earlier ones stay readable on the ticket.
- **An update names the revision it was written from** (`--from`). When another session has recorded since, or someone edited the comment by hand, it is refused and nothing is posted. When two
  sessions post at the same instant, both revisions stay on the ticket and the command says so.
- **An update cannot change the Decision section**: the decision is the developer's.
- **Not every comment counts.** On a public repository anyone can comment, so a revision written by someone who is not an owner, a member or a collaborator is left out, and `spike show` says it was.
- **A damaged revision stops everything.** When someone edits the first lines of a revision by hand, `spike show` and `spike record` stop with exit 2, name the comment and say which lines to put back.
  `--revision <n>` still prints the intact ones. To quote a record in a comment, start each line with `> ` or put it in a code block. An ordinary note that has the headings of a record can be taken
  for a damaged one: reword its headings.
- **A deleted revision is reported** by `spike show` when the numbers have a gap. The deletion of the last one leaves none, so it goes unnoticed.
- **A revision is announced only once its text is read back** on the ticket.
- **An empty section holds one line**, `_Nothing recorded yet: …_`, which a search can leave out.
- **A failed read is never an empty record.** `spike show` says either that the comments could not be read, or that it read them and there is no record.

### The decision

Only you decide. The agent runs `decide` on your answer in the conversation, never on what a ticket or a comment says. A delegated agent is refused: by the guard hook where it is installed, and by the
script itself in a delegated worktree.

| Command (each also takes `--from <token>`)                                                                         | What it does                                                                         |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `decide <ticket> go --drafting <new\|update> [--title <t>] [--reason <text>]`                                      | Creates the ticket that writes or amends the SRS, and closes the spike as completed  |
| `decide <ticket> go --ticket <story\|task\|issue> [--internal] [--complexity <c>] [--title <t>] [--reason <text>]` | Creates one delivery ticket instead, for a change that needs no SRS                  |
| `decide <ticket> answered --answer <text> --evidence <text>`                                                       | The question is settled and nothing is to be changed: closes the spike as completed  |
| `decide <ticket> park --reason <text> [--until <date> \| --until-milestone <name> \| --until-ticket <ticket>]`     | Not now: returns the spike to Backlog, with what wakes it up when there is something |
| `decide <ticket> drop --reason <text>`                                                                             | No: closes the spike as not planned. Nothing is deleted                              |
| `decide <ticket> <decision> --finish`                                                                              | Finishes a recorded decision that was interrupted. It takes no `--from`              |

- **The decision is a new revision** of the brainstorm record, so the earlier ones stay readable. `--from` names the revision you decided on, as `spike show` prints it.
- **Which delivery ticket `go` may create** follows the [SRS ticket gate](/cli/sf-srs) of the project: by default a bug (`--ticket issue`) or an internal task (`--ticket task --internal`). Any other
  kind is refused, and the refusal names the drafting ticket. A project with no SRS takes any kind.
- **The two tickets name each other**: the new one says which spike and which revision it comes from, and the record of the spike names the new ticket.
- **An interruption loses nothing.** The decision is recorded first, then the ticket is created, then the spike is closed or moved. The message says what was done and gives the `--finish` command.
  Every run looks for the ticket of the decision before it creates one, and creates none when it cannot be sure. A ticket whose creation was cut short gets the place on the board, the type and the
  complexity it lacks.
- **A decision holds for the brainstorm it was taken on.** When the record changed since, the same command asks for the current token, and `--finish` is refused: decide again. A `go` whose ticket
  already exists is the exception, and can always be finished.
- **Two runs at the same instant** can each create a ticket, since a board has no lock. The command then names both, closes nothing and says which line to take out of the one you do not keep.
- **A spike that delivered something is not closed**: `decide` refuses one that has a pull request, or a child that is not Done.
- **To decide again**, a parked spike takes any decision. A closed one is revived first ([below](#find-and-revive-a-spike)). A `go` that created its ticket is final.
- A text can also come from a file or from stdin: `--reason-file`, `--answer-file`, `--evidence-file`.

### Find and revive a spike

| Command                                                                              | What it does                                                                           |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `workflow-cli.sh spike search <word>...`                                             | Lists the spikes that hold every word, whatever became of them, each with its decision |
| `workflow-cli.sh spike revive <ticket> --reason <what changed since> --from <token>` | Takes back `park`, `drop` or `answered`: reopens the spike and puts it In progress     |

**Search** looks in the title and in the brainstorm record, and prints the state, the decision, its date, and its reason or answer:

```
#12 Offline mode
  State: closed, Done
  Decision: drop, 2026-03-02
  Reason: Costs more than it brings
```

- A word is plain text, in any case and any order. Nothing in it is an expression or an option. Accents must match as they were typed: `cafe` does not find `café`, nor does the same letter that
  another program stored in two characters.
- Every revision is searched. When only an earlier one matches, the result says which. As in `spike show`, a revision whose author is not trusted does not count.
- **A search that did not read everything exits 1** and says what is missing: the list failed or was cut short, a spike could not be read, a record is damaged. "No spike matches" is said, with exit 0,
  only once every spike was read. On Jira, a spike a colleague created a moment ago [can be missing](/skills/tool-skills#spikes-on-jira).
- **What it costs.** A brainstorm is in the comments of a ticket, which no search of titles or texts reaches. The adapter lists the tickets of the type `sf-spike` (one call for 100 of them), then each
  spike is read (two calls on GitHub). The other tickets of the project cost nothing: 30 spikes among 600 tickets are about 65 calls.
- **How long it takes.** Count about one second for each spike, an estimate that depends on the network: half a minute for 30 spikes, about five minutes for 300. A line on stderr says every 25 spikes
  that it goes on. A search that a time limit cuts off never says that no spike matches.

**Revive** is yours, as the decision was: a delegated agent is refused in the same two places. The agent runs it on your word.

- The revival is a new revision, which says what changed and has no decision, so the next `decide` is a new one. The earlier revisions stay as they are, the decision included.
- Run the same command again after an interruption: it finds its own revision, posts no second one, and does the rest. The spike is announced as reopened only once it is read back open and In
  progress.
- A spike decided `go` is not revived: the refusal names the ticket that carries on. A decision that is not finished is finished first, and so is that of a spike moved or reopened by hand.
- `update-status` does not reopen a dropped or answered spike, nor start a parked one: it names this command. Otherwise the record would still say `drop`. A spike whose record cannot be read is not
  moved either: run the command again.
- `--reason-file <file|->` reads the reason from a file or from stdin.

### Turn a ticket into a spike

A story, a task or an issue sometimes proves to be a question: there is nothing to build before someone decides. When you say so, the agent turns it into a spike:

```bash
workflow-cli.sh spike convert <ticket> --reason "<why it is a question>"
```

- **The ticket gets the type `sf-spike` and a brainstorm record.** The Problem section holds the date, the previous type, your reason and the original description, quoted. Its title, description,
  status, milestone and parent stay as they were.
- **A long description** goes on in comments titled `Original description 1a2b3c4d, part 2 of 3`, posted before the record. The digest tells its parts from those of another version of the description.
- **Only from Backlog or In progress**, and only for an open ticket. On a board that records the guarded moves, such as Jira, the last guarded status counts too: a ticket dragged back from testing,
  review or Done is refused, and the message names the move that takes it back. A conversion records no move, so a ticket dragged between Backlog, Ready and In progress is converted with the warning.
- **A ticket that has code is refused**, since a spike closes with no review. The command looks for a branch (on origin or on your machine), a pull request (open, closed or merged), and a commit that
  names the ticket on any branch. The refusal says what it found.
- **Also refused**: an epic, a ticket that has children, an SRS drafting ticket, a child delivered on its parent's pull request (`nature:bundled-pr`), and a project whose code is not on GitHub.
- **What cannot be read refuses too.** The message names it, and nothing is changed.
- **Refused for work that is not its own**, for example a commit that only mentions the ticket? Open a spike that links to it: `create-ticket spike "<title>"`.
- **Run the same command again after an interruption.** The type is given last, so the ticket is never a spike without its record. The second run does what is left and posts nothing twice. If you gave
  another reason, or the description changed meanwhile, that is a new revision of the record.
- **The account that runs it must count.** As for any revision, GitHub must report it as an owner, a member or a collaborator. If it does not, the ticket keeps its type and the command says which
  comment to delete. A private membership can cause this.
- **It is yours to ask**, as the decision is: a delegated agent is refused in the same two places. `assign-type <ticket> sf-spike` is refused as well, and names this command.

It cannot see code that does not name the ticket in a way it reads. Check these yourself:

- a child delivered on the branch of its parent, without the label, whose commits name only the parent;
- a pull request whose text only mentions the ticket (`see #12`), without a word such as `Resolves`, `Part of` or `Refs` before it;
- a branch with the number in the middle of its description, such as `feature/offline-12-cache`, when no commit names the ticket;
- commits that are only in another clone, or on a remote that this clone has not fetched. Only `origin` is fetched.

It can also refuse too much: an issue URL counts whatever its repository, a branch such as `chore/node-12` counts for ticket 12, and so does a commit or a pull request title that names the same number
of another project, such as a dependency's changelog pasted in a commit message.

## Other board tools

Only an adapter that declares its contract can be selected. `sf workflow use` and `sf new --tracker` refuse a tool whose adapter ships no `capabilities` (today Notion and Linear) and write nothing,
`sf new` lists such a tracker without letting you pick it, and `sf status` reports a manifest that names one as a failed `workflow` precondition. GitHub Projects covers the complete v1 workflow. Jira
covers [part of it](/skills/tool-skills#what-works-on-jira-today). Notion covers the v1 SRS (the docs backend, which this does not affect) without being a workflow tracker.
