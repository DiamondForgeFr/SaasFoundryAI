# sf ci

Where each kind of CI work runs, and the full test runs of delegated agents kept within a limit.

`sf ci placement`, `sf ci policy set` and `sf ci resources list` say where the project's CI runs: the agent's tests while coding, the pull-request-ready check, the nightly full suites and the release
builds, each on GitHub, on this computer or on a machine you lend. The choice is yours and is recorded in `.saasfoundry.json`, so changing it later does not mean rewriting workflows by hand. Three
hard constraints keep it safe whatever you choose: a fork's pull requests stay on GitHub, secrets go only where they may, and work runs only on a platform it exists on. See [Placement](#placement),
[Constraints](#constraints), [Policy](#policy) and [Resources](#resources).

Several agents build tickets at once, each in its own worktree of the same clone. Each one runs the full suites at the end of its AI testing, and two or three full suites on one computer fight for
every core and slow each other down. `sf ci queue` makes the runs wait in line: at most N of them go at once in the clone, the heavy local validation before the suites, first in first out within each
stage.

## Usage

```bash
sf ci placement [--json]
sf ci policy set fixed <resource> [--yes] [--dry-run] [--json]
sf ci resources list [--json]
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` takes the command and its arguments after `--`. It runs them with no shell, so a chain such as `npm test && npm run lint` is two runs, not one: queue each of them.

## The verbs

| Verb             | What it does                                                                                                                                                 | Permission for an agent                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `placement`      | Prints, for each kind of work, the resource it runs on and why, with the constraint that moved it. `--json` gives the same as a versioned object             | Allowed                                                          |
| `policy set`     | Shows the placement a policy gives, once the constraints are applied, and writes `ci.policy` and `ci.placement` to `.saasfoundry.json` after you validate it | Asks, and the guard hook refuses a real run to a delegated agent |
| `resources list` | Lists GitHub, this computer and the machines you lend, with what each commits. `--json` gives the same as a versioned object                                 | Allowed                                                          |
| `queue run`      | Waits for a slot, runs the command, releases the slot and exits with the command's code                                                                      | Asks: it runs any command                                        |
| `queue status`   | Prints the limit and where it comes from, the holders, the line in order and the last green runs. `--json` gives the same as a versioned object              | Allowed                                                          |
| `queue limit`    | Records N in `modules.harness.tests.maxConcurrentFullRuns` of `.saasfoundry.json`. `default` removes the key, which means one run at a time                  | Asks, and the guard hook refuses it to a delegated agent         |

## Placement

`sf ci placement` prints, for each kind of work, the resource it runs on and why:

```text
CI placement (policy: fixed, default placement; recorded in .saasfoundry.json)

  agent tests while coding  local   default: as before the placement existed
  pull-request-ready check  local   default: as before the placement existed (gate: 12 statuses from workflow.localCi.requiredStatuses)
    from a fork             github  constraint: fork-pr-public: a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only; moved from local
  nightly full suites       github  default: as before the placement existed
  release builds            github  default: as before the placement existed

Resources: github (plan not stated), local (this computer, macos arm64)
Repository: public (read from GitHub)
Overflow: when this computer is loaded, the work of this computer may run on github (ci.overflow)
```

The four kinds of work are `agentTests` (the agent's tests while coding), `prReady` (the pull-request-ready check), `nightly` (the nightly full suites) and `release` (the release builds). The reason
is `policy: fixed on <resource>` when you chose the resource, `policy: recorded in ci.placement` when the recorded placement differs from it, `default: as before the placement existed` when nobody
chose, and `constraint: <id>: <why>; moved from <resource>` when a [constraint](#constraints) put the kind where it is. A kind that no resource can take shows `none` and `unplaced: <why>`.

The `Needs` line (only when a kind declares a need) and the `Repository` line say what the constraints were read against: what each kind needs, and the visibility of the repository, read from GitHub
with `gh`, or not read.

**A project that records nothing runs as it did before the placement existed**: the agent's tests and the pull-request-ready check on this computer, the nightly suites and the release builds on
GitHub. `sf update` records that default in `ci` through a numbered migration (005, `declare-ci-placement`), `sf new` writes it, and a project that `sf update` has not reached yet reads the same
default. A value that does not hold in `ci` is reported with its remediation and read as the default of its kind, which keeps the pull-request-ready check on this computer; `sf workflow validate`
reports the same issues.

The `(gate: ...)` beside the pull-request-ready check says which check makes a pull request ready where it is placed, and it is the one `workflow-cli.sh local-ci-gate`, `ready-pr` and `create-pr`
apply:

| Placed on                                                    | The gate shown                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `local`                                                      | `12 statuses from workflow.localCi.requiredStatuses` (or the Molten jobs, or the agent's status) |
| A machine an executor drives                                 | The same statuses, `published from mac-mini (ci.placement.prReady: mac-mini)`                    |
| `github`                                                     | `the required checks of the base branch on GitHub (ci.placement.prReady: github)`                |
| A machine registered as a self-hosted runner (`via: runner`) | `the required checks of the base branch on GitHub, run on mac-mini, a self-hosted runner (...)`  |

A placement the gate cannot use shows the local statuses and says why on the same line. A recorded placement that no longer holds against the constraints of the CI shows `refused: ...`: the gate
refuses until it is fixed. See [The pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate) for what each gate reads and what a refusal names. `sf status` and
`sf workflow show` print the same line.

`--json` is versioned (`placementVersion`) and carries the policy, the resources, the `needs`, what the constraints were read against (`context`: the visibility and where it came from, the platform of
this computer), each kind with its reason (its `resource` is `null` when no resource can take it), `forkPullRequests` (where the pull requests from a fork run, or `null`), the overflow and the issues.
It is what the pull-request-ready gate of the harness reads, rather than `ci.placement` in the manifest.

## Constraints

Three hard constraints apply to every policy, `fixed` today and `auto` later. They are checks, not rewrites: a policy says where you want the work, and the placement that is shown and written is the
one where none of them is broken. Each is named when it moves a kind, so that nothing moves silently.

| Constraint        | Rule                                                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-pr-public`  | The pull requests from a fork of a public repository run on GitHub-hosted runners only: they run code from outside the project, so never on this computer or on a machine you lend      |
| `secrets-trusted` | Work that needs secrets goes only to this computer, to a machine with `"trusted": true`, or to GitHub when `ci.resources.github.trusted` is `true`                                      |
| `platform-match`  | Work that names a platform (and an architecture) goes only to a resource that has it: GitHub hosts every one, this computer is the one that reads the placement, a machine says its own |

**The fork row.** A fork's pull requests are not a kind of work you place: they are the pull-request-ready check run on code that is not yours. `sf ci placement` shows where they run beside that check
(`from a fork`), derived from the visibility of the repository and never recorded. It shows nothing on a private or internal repository, and nothing when the check already runs on GitHub. When the
visibility cannot be read (no `gh`, no remote, no access, no answer in ten seconds), the repository is treated as public: the safe reading. The repository that is asked is the one the project pushes
to, named by its push remote (never the one `gh` would pick by default, which in a fork can be the upstream); a push remote that is not a GitHub repository gets no question.

**`ci.placement.prReady` is where the project's own pull requests run, and only those.** A pull request from a fork of a public repository always runs on GitHub-hosted runners, whatever is recorded:
the rule is derived on every read and never written to the manifest, so a script that routes `pull_request` jobs must take the fork row from `sf ci placement --json` (`forkPullRequests`), never from
`ci.placement.prReady`. When the check needs secrets and GitHub does not keep them, the fork row is `none` and the placement says so in an issue of its own, filed under `ci.placement.forkPullRequests`
and not under `ci.placement.prReady`: those pull requests have nowhere to run, and either `ci.resources.github.trusted` or `ci.needs.prReady.secrets` is what to change. The
[pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate) refuses only on the `state` issues about `ci.placement.prReady`: this one depends on a read of the visibility of the
repository over the network, and that gate never serves a fork's pull request, so it does not stop the project's own.

**What a kind needs** is declared in `ci.needs`, per kind of work, and absence means it needs nothing, so a project that declares nothing is placed exactly as before:

```json
"needs": {
  "release": { "secrets": true, "platform": "macos", "arch": "arm64" }
}
```

`secrets` is `true` when the work uses secrets (a signing certificate, a key), `platform` is `linux`, `macos` or `windows`, and `arch` is `x64` or `arm64`. `ci.resources.github.trusted` says that the
project keeps the secrets of its jobs in GitHub's encrypted secrets; absent means no, so a job that uses secrets goes to GitHub only by a choice you recorded. `local` always counts as trusted for
secrets: it is your own computer, which in a team means whichever computer drives the ticket. No command writes `ci.needs` or `github.trusted`: they are statements about your project, which you make
in `.saasfoundry.json`, and `sf workflow validate` checks them.

**Where a kind goes when a constraint refuses its resource.** One search, whatever the constraints: the first resource that meets all of them wins. It looks first at where the refusing constraint
points (GitHub, for a fork's pull requests), then at the machines you declared, in order, then at GitHub. It never picks this computer, which is where you are, not a place to send work to. A move for
one constraint can therefore never break another. When nothing qualifies, the kind is unplaced: `none`, with what to declare.

```text
Policy: fixed on mac-mini (was: fixed, default placement)

  agent tests while coding  local       -> mac-mini
  pull-request-ready check  local       -> mac-mini
    from a fork             github         (constraint: fork-pr-public: a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only; moved from mac-mini)
  nightly full suites       github      -> mac-mini
  release builds            mac-studio     (unchanged; constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

The manifest records the placement as resolved, and `sf ci placement` finds the constraint again on every read, so it keeps naming it. A recorded kind that is no longer what the constraints give (a
machine stopped being trusted, a need was added) is reported as an issue of its own, shown where the constraints put it now, and `sf ci policy set` records it again. Such an issue describes the state
of the manifest, so it never stops that command; an issue about a `ci.needs`, `ci.resources` or `ci.policy` that does not hold does.

**`ci.placement` is authoritative only while `sf ci placement` reports no `state` issue.** Until `sf ci policy set` records it again, the manifest keeps the resource it was written with, which a
constraint now refuses. A script that routes work runs `sf ci placement --json`, takes `kinds[].resource` and `forkPullRequests` from it, and refuses to route when an issue has `"kind": "state"` or a
resource is `null`. Reading `.ci.placement` with `jq` is for a look at the manifest, not for a decision.

## Policy

`sf ci policy set fixed <resource>` puts every kind of work on one resource, whatever the visibility of the repository. `<resource>` is `github`, `local` or the label of a machine that
`ci.resources.machines` declares; any other value is refused. `auto`, where the placement follows the repository and the machines, comes with a later release and is refused too.

The command shows the resulting placement before it writes anything, with the [constraints](#constraints) applied:

```text
Policy: fixed on github (was: fixed, default placement)

  agent tests while coding  local   -> github
  pull-request-ready check  local   -> github
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

A placement that leaves a kind no resource to run on is never written: the command shows the placement, says which kind cannot be placed and why, names what to declare, and exits `2`, with `--yes` and
with `--dry-run` as well, since there is nothing it could write:

```text
  release builds            none       (unchanged; unplaced: secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted and macos)

sf ci policy set: not written: release builds cannot be placed: secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted and macos.
Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub, then run it again.
```

With `--json` the same refusal prints the preview with `"refused": true` and the `unplaced` kinds.

It writes only when you validated that placement:

- `--yes` is the validation, and `--dry-run` shows the placement and writes nothing, even with `--yes`;
- at a terminal, the command asks (the default answer is no);
- without a terminal and without `--yes`, it shows the placement, writes nothing and exits `2`. A coding agent shows the placement to you and passes `--yes` only on your answer: the permission prompt
  of `--yes` is the second validation, and the guard hook refuses a real run to a delegated agent (`--dry-run` stays allowed);
- `--json` never asks, at a terminal or not: its output is the preview, which a question would hold back. Without `--yes` it prints the preview with `"refused": true`, writes nothing and exits `2`;
  `--dry-run --json` only shows it, and `--yes --json` writes it.

The write goes through the same atomic, edit-detecting replacement as the other commands that write the manifest, and keeps every key outside `ci.policy` and `ci.placement`, `ci.overflow` included. If
`ci` changed between the preview and the write, nothing is written (exit `1`).

**The agent instructions follow the placement.** The AI testing status the agents read holds the steps of the pull-request-ready check between two markers, and they say where the check runs: on
GitHub, the agent waits for the forge checks and runs no local pipeline. Once the placement is recorded (and when it already was), the command names the installed documents that do not say it yet:

```text
Recorded in .saasfoundry.json.
The agent instructions follow the placement: run sf agents refresh to update .claude/skills/sf-workflow/statuses/3-ai-testing.md.
```

`sf agents refresh` rewrites the steps for the recorded placement, in the project's copy and in the shared one; `sf agents refresh --scope shared` is the call that updates the copy the team shares.
`--json` lists the documents as `instructionsStale`, a key present only when the list is not empty. The command itself writes none of them, and a document it cannot look at never fails it. What the
steps say for each placement is under [the pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate).

## Resources

`ci.resources` declares where the CI can run. `github` (the repository's own runners) and `local` (this computer, whichever one drives the ticket) are always resources; their keys only record what is
known about them: the plan of the repository's owner (`free`, `pro`, `team` or `enterprise`, optional), whether the project keeps its secrets in GitHub (`trusted`, optional, see
[Constraints](#constraints)), and nothing about this computer, since it differs per developer in a team. A machine you lend is listed in `ci.resources.machines`:

```json
"resources": {
  "github": { "plan": "free" },
  "local": {},
  "machines": [
    {
      "label": "mac-mini",
      "platform": "macos",
      "arch": "arm64",
      "trusted": true,
      "commitment": { "maxCores": 4, "maxMemoryGb": 8, "maxDiskGb": 40, "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }], "lowPriority": true },
      "via": "executor"
    }
  ]
}
```

`via` says how the machine is driven, and it is optional: `executor` (the default) when an executor such as MoltenTerm drives it over SSH and publishes the `local-<job>` statuses of the jobs that ran
there, `runner` when it is registered as a self-hosted runner of the repository, whose verdicts are the forge's own checks. The pull-request-ready gate reads the first as local statuses and the second
as the required checks of GitHub. A `via` that is neither drops the machine, and adding it needs no migration.

**The manifest names a machine, it never locates or unlocks it.** It holds a label, a platform, a trust flag (whether secrets may go there) and what the owner commits, and never an address, a host
name, a user, a key or a token: how to reach the machine stays on your computer, in your SSH configuration or the executor's own configuration, never in a repository other people clone. The schema
refuses any other key in the `ci` block, wherever it sits (in `ci` itself beside `resources`, `needs`, `policy`, `placement` and `overflow`, in `ci.policy`, in `ci.overflow`, in a need, beside
`github`, `local` and `machines`, in `github`, in `local`, which holds nothing, in a machine, in its commitment or in one of its windows), and the reader reports one (`sf ci placement`,
`sf workflow validate`) by its name, without echoing its value, and reads the object without it. While one is reported, `sf ci policy set` writes nothing (exit `2`), so that the key is never written
back with the placement. A label is at most 32 letters and digits joined by one `_` or `-`, never only digits, and has no dot, so a host name or an address cannot be one; `github` and `local` are
reserved in any case.

`sf ci resources list` prints the declared resources and what each machine commits:

```text
CI resources (recorded in .saasfoundry.json)

  github        the repository's own runners (plan not stated)
  local         this computer, whichever one drives the ticket

No machine is lent to the CI.
```

Adding, removing and onboarding a machine come with later tickets: until then a machine is declared by hand in `.saasfoundry.json`, and `sf workflow validate` checks it.

## The queue of full runs

The sections from here to "Known gaps" are about `sf ci queue`.

## The limit

The limit is `modules.harness.tests.maxConcurrentFullRuns`, a whole number from 1 to 16. Absence means 1. Only `sf ci queue limit` writes it, so a project never has to run it to be covered, and a
project that was already there needs no migration.

A hand-edited value that does not hold reads as the default, and `sf ci queue status` and `sf workflow validate` report it with the remediation.

The limit is read from the manifest of the checkout the command runs in. Lowering it leaves the runs already going alone and gives no new slot above it; raising it takes effect on the next poll.

## Stages

The stage orders the line. `molten ci run …` and `npm run test:pre-push` are `local-ci`: the heavy local validation of a ticket, which goes before the suites. Any other command is `suites`. `--stage`
overrides the inference. Within a stage the order is the arrival, then the token.

## Waiting

A run that waits prints one line on each change, on stderr:

```text
sf ci queue: waiting, 2nd of 3; held by #1438 (local-ci, 12 min)
```

A coding agent runs the command in the background and watches it; the agent keeps doing the work that needs no full run meanwhile. `--wait <minutes>` gives up after that many minutes (180 by default)
and exits `75`.

`--no-wait` makes one attempt. When no slot is free it exits `75` and keeps the run's place for five minutes, so a retry within that lease keeps its place. This is for hosts that cannot keep a long
command running.

## Reuse of a green run

On exit `0`, with the checkout clean before and after the run (untracked files count: a new spec changes what Jest runs), the command appends the run to `runs.jsonl`: its tree, head, command, stage
and time.

Before queueing, the same command on the same clean tree with a green record returns `0` at once and prints `reused: green on <sha> (same tree), <date>`. `--no-reuse` forces the run. A red run,
another command, another tree or a dirty tree is never reused.

`molten ci run` already skips the jobs green on the same code when run without `--force`. The wrapper's reuse covers the npm fallback, and the record is kept for at most 64 KiB, the oldest records
dropped first.

## Where the state lives

Under `<git-common-dir>/saasfoundry/ci-queue/`, the Git directory of the clone that every worktree shares and Git never tracks:

- `slot-<i>.json`, one per slot, taken with an exclusive create;
- `wait-<key>.json`, one per run in line;
- `runs.jsonl`, the green runs.

Nothing is written to the tree, no absolute path is written, and the files are mode `0600` in a `0700` directory. The machine's name is recorded only to tell the entries of this machine from those of
another one that shares the disk.

A stale entry is removed on the next look: a slot whose wrapper and child are both dead; on another machine, a slot without a heartbeat for ten minutes. An empty or unreadable file is never read as
free.

If the directory cannot be written (a sandbox that forbids writes under `.git`), the command fails with exit `1` and names the path. It never falls back to another directory, which would break the
limit silently.

## Nested runs

The wrapper gives its child the environment variable `SAASFOUNDRY_CI_QUEUE_SLOT`. A nested `sf ci queue run` that sees its parent's live token runs at once, so an npm script that calls the queue does
not wait for itself. Do not put the wrapper inside a pipeline job: a job run by MoltenTerm does not inherit the variable, so it would wait for a slot that the run around it may hold.

## The guard

The guard hook makes the queue binding for a delegated agent (#1471). Outside `sf ci queue run --`, it refuses `npm test`, `npm run test:pre-push`, `npm run test:full`, `npm run test:docker*` (not
`npm run test:docker:list`, which only prints a lane) and `molten ci run`, and the refusal names the queued form of the command the agent typed:

```text
sf ci queue run --ticket <n> -- npm run test:pre-push
```

The same command behind `sf ci queue run --` is allowed, and so are the session and the developer in the primary checkout. No escape hatch is added: an agent that cannot wait for a slot stops and says
so. What is refused, how a line is read, what the hook line costs an ordinary command, and what the rule does not see are in [the guard hook](./sf-agents.md#a-full-test-run-outside-the-queue).

The wrapper hides nothing from the guard. The command it starts is read as a command of its own, with every rule of the hook: `sf ci queue run -- gh pr merge 12`, `… -- gh pr ready 12`, a nature
label, `ready-pr`, `--skip-local-ci` or a bypass variable are refused behind it as they are bare, and so is `sf ci queue limit <n|default>`, which is the developer's to run
([what the queue starts](./sf-agents.md#what-the-queue-starts-is-read-too)).

## Known gaps

- A run started from the MoltenTerm interface is not counted.
- A developer's own `npm test` typed outside the wrapper is not counted: the guard refuses it to a delegated agent only.
- Other projects on the same machine are not counted: the limit is per clone.
- The pre-commit hook's full Jest run does not queue: a commit must not wait for an agent.
- The guard reads the command an agent wrote, for `npm` and `molten`: a script that runs the suites inside (`bash scripts/check.sh`), `npx jest` with no path, `pnpm test` and the scripts it does not
  name (`npm run test:unit`) are not refused.

## Remote overflow

When `ci.overflow` is set in `.saasfoundry.json`, the executor may send the jobs of the local CI elsewhere when this computer is loaded: to the repository's runners (`"to": "github"`) or to a machine
that `ci.resources.machines` declares (`"to": "mac-mini"`). A target that is not a declared resource is refused, `local` included, and `sf ci placement` and `sf workflow validate` report it. That is
documented with [the workflow system](../guide/workflow-system.md); the queue does not change it.

## Exit codes

| Code | Meaning                                                                                                                                                                                                                                         |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | The command's own exit code, passed through by `queue run`                                                                                                                                                                                      |
| `75` | No slot came in time (`--wait`), or none was free under `--no-wait`: the holders are named, and a retry keeps the place                                                                                                                         |
| `2`  | `policy set` said no on purpose: a resource that is not declared, a mode that is not `fixed`, a `ci` block that does not hold, a kind that no resource can take, or a placement that nobody validated (no `--yes`, and no terminal or `--json`) |
| `1`  | The command cannot be used: not a Git checkout, no `.saasfoundry.json` or not JSON, an unwritable queue directory, a bad argument, no command after `--`, or a `ci` block changed since the preview                                             |

`sf ci placement` and `sf ci resources list` exit `0` even when the block has issues: the default is read and the issues are shown.

## Examples

```bash
# Where does each kind of work run, and why
sf ci placement
```

```bash
# Look at the placement of putting everything on GitHub, and write nothing
sf ci policy set fixed github --dry-run
```

```bash
# Record it, once you have read the placement above (this computer is `local`)
sf ci policy set fixed github --yes
```

```bash
# Queue the full suites of a ticket, as its agent runs them
sf ci queue run --ticket 1330 -- npm test
```

```bash
# Queue the heavy local validation, which goes before the suites
sf ci queue run --ticket 1330 -- molten ci run origin/feature/1330-ci-queue
```

```bash
# Allow two full runs at once in this clone, recorded in .saasfoundry.json
sf ci queue limit 2
```

```bash
# Who holds the slots, and who waits
sf ci queue status
```
