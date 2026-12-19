# sf ci

Where each kind of CI work runs, and the full test runs of delegated agents kept within a limit.

`sf ci placement`, `sf ci policy set` and `sf ci resources list` say where the project's CI runs: the agent's tests while coding, the pull-request-ready check, the nightly full suites and the release
builds, each on GitHub, on this computer or on a machine you lend. The choice is yours and is recorded in `.saasfoundry.json`, so changing it later does not mean rewriting workflows by hand. See
[Placement](#placement), [Policy](#policy) and [Resources](#resources).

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

| Verb             | What it does                                                                                                                                    | Permission for an agent                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `placement`      | Prints, for each kind of work, the resource it runs on and why. `--json` gives the same as a versioned object                                   | Allowed                                                          |
| `policy set`     | Shows the placement a policy gives and writes `ci.policy` and `ci.placement` to `.saasfoundry.json` after you validate it                       | Asks, and the guard hook refuses a real run to a delegated agent |
| `resources list` | Lists GitHub, this computer and the machines you lend, with what each commits. `--json` gives the same as a versioned object                    | Allowed                                                          |
| `queue run`      | Waits for a slot, runs the command, releases the slot and exits with the command's code                                                         | Asks: it runs any command                                        |
| `queue status`   | Prints the limit and where it comes from, the holders, the line in order and the last green runs. `--json` gives the same as a versioned object | Allowed                                                          |
| `queue limit`    | Records N in `modules.harness.tests.maxConcurrentFullRuns` of `.saasfoundry.json`. `default` removes the key, which means one run at a time     | Asks: it writes the manifest                                     |

## Placement

`sf ci placement` prints, for each kind of work, the resource it runs on and why:

```text
CI placement (policy: fixed, default placement; recorded in .saasfoundry.json)

  agent tests while coding  local   default: as before the placement existed
  pull-request-ready check  local   default: as before the placement existed (gate: 12 statuses from workflow.localCi.requiredStatuses)
  nightly full suites       github  default: as before the placement existed
  release builds            github  default: as before the placement existed

Resources: github, local (this computer)
Overflow: when this computer is loaded, the work of this computer may run on github (ci.overflow)
```

The four kinds of work are `agentTests` (the agent's tests while coding), `prReady` (the pull-request-ready check), `nightly` (the nightly full suites) and `release` (the release builds). The reason
is `policy: fixed on <resource>` when you chose the resource, `policy: recorded in ci.placement` when the recorded placement differs from it, `default: as before the placement existed` when nobody
chose, and, from the tickets that follow, `constraint: <why>` when something forced it.

**A project that records nothing runs as it did before the placement existed**: the agent's tests and the pull-request-ready check on this computer, the nightly suites and the release builds on
GitHub. `sf update` records that default in `ci` through a numbered migration (005, `declare-ci-placement`), `sf new` writes it, and a project that `sf update` has not reached yet reads the same
default. A value that does not hold in `ci` is reported with its remediation and read as the default of its kind, which keeps the pull-request-ready check on this computer; `sf workflow validate`
reports the same issues.

`--json` is versioned (`placementVersion`) and carries the policy, the resources, each kind with its reason, the overflow and the issues.

## Policy

`sf ci policy set fixed <resource>` puts every kind of work on one resource, whatever the visibility of the repository. `<resource>` is `github`, `local` or the label of a machine that
`ci.resources.machines` declares; any other value is refused. `auto`, where the placement follows the repository and the machines, comes with a later release and is refused too.

The command shows the resulting placement before it writes anything:

```text
Policy: fixed on github (was: fixed, default placement)

  agent tests while coding  local   -> github
  pull-request-ready check  local   -> github
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

It writes only when you validated that placement:

- `--yes` is the validation, and `--dry-run` shows the placement and writes nothing, even with `--yes`;
- at a terminal, the command asks (the default answer is no);
- without a terminal and without `--yes`, it shows the placement, writes nothing and exits `2`. A coding agent shows the placement to you and passes `--yes` only on your answer: the permission prompt
  of `--yes` is the second validation, and the guard hook refuses a real run to a delegated agent (`--dry-run` stays allowed);
- `--json` never asks, at a terminal or not: its output is the preview, which a question would hold back. Without `--yes` it prints the preview with `"refused": true`, writes nothing and exits `2`;
  `--dry-run --json` only shows it, and `--yes --json` writes it.

The write goes through the same atomic, edit-detecting replacement as the other commands that write the manifest, and keeps every key outside `ci.policy` and `ci.placement`, `ci.overflow` included. If
`ci` changed between the preview and the write, nothing is written (exit `1`).

## Resources

`ci.resources` declares where the CI can run. `github` (the repository's own runners) and `local` (this computer, whichever one drives the ticket) are always resources; their keys only record what is
known about them: the plan of the repository's owner (`free`, `pro`, `team` or `enterprise`, optional), and nothing about this computer, since it differs per developer in a team. A machine you lend is
listed in `ci.resources.machines`:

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
      "commitment": { "maxCores": 4, "maxMemoryGb": 8, "maxDiskGb": 40, "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }], "lowPriority": true }
    }
  ]
}
```

**The manifest names a machine, it never locates or unlocks it.** It holds a label, a platform, a trust flag (whether secrets may go there) and what the owner commits, and never an address, a host
name, a user, a key or a token: how to reach the machine stays on your computer, in your SSH configuration or the executor's own configuration, never in a repository other people clone. The schema
refuses any other key in `ci.resources`, wherever it sits (beside `github`, `local` and `machines`, in `github`, in `local`, which holds nothing, in a machine, in its commitment or in one of its
windows), and the reader reports one (`sf ci placement`, `sf workflow validate`) by its name, without echoing its value, and reads the object without it. While one is reported, `sf ci policy set`
writes nothing, so that the key is never written back with the placement. A label is at most 32 letters and digits joined by one `_` or `-`, never only digits, and has no dot, so a host name or an
address cannot be one; `github` and `local` are reserved in any case.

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

## Known gaps

- A run started from the MoltenTerm interface is not counted.
- A developer's own `npm test` typed outside the wrapper is not counted.
- Other projects on the same machine are not counted: the limit is per clone.
- The pre-commit hook's full Jest run does not queue: a commit must not wait for an agent.
- Enforcement is by the status docs and the wrapper: a guard that refuses an unqueued full run is not in this release.

## Remote overflow

When `ci.overflow` is set in `.saasfoundry.json`, the executor may send the jobs of the local CI elsewhere when this computer is loaded: to the repository's runners (`"to": "github"`) or to a machine
that `ci.resources.machines` declares (`"to": "mac-mini"`). A target that is not a declared resource is refused, `local` included, and `sf ci placement` and `sf workflow validate` report it. That is
documented with [the workflow system](../guide/workflow-system.md); the queue does not change it.

## Exit codes

| Code | Meaning                                                                                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | The command's own exit code, passed through by `queue run`                                                                                                                                                    |
| `75` | No slot came in time (`--wait`), or none was free under `--no-wait`: the holders are named, and a retry keeps the place                                                                                       |
| `2`  | `policy set` said no on purpose: a resource that is not declared, a mode that is not `fixed`, a `ci` block that does not hold, or a placement that nobody validated (no `--yes`, and no terminal or `--json`) |
| `1`  | The command cannot be used: not a Git checkout, no `.saasfoundry.json` or not JSON, an unwritable queue directory, a bad argument, no command after `--`, or a `ci` block changed since the preview           |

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
