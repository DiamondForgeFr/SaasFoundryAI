# sf ci

Keep the full test runs of delegated agents within a limit.

Several agents build tickets at once, each in its own worktree of the same clone. Each one runs the full suites at the end of its AI testing, and two or three full suites on one computer fight for
every core and slow each other down. `sf ci queue` makes the runs wait in line: at most N of them go at once in the clone, the heavy local validation before the suites, first in first out within each
stage.

## Usage

```bash
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` takes the command and its arguments after `--`. It runs them with no shell, so a chain such as `npm test && npm run lint` is two runs, not one: queue each of them.

## The three verbs

| Verb           | What it does                                                                                                                                    | Permission for an agent      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `queue run`    | Waits for a slot, runs the command, releases the slot and exits with the command's code                                                         | Asks: it runs any command    |
| `queue status` | Prints the limit and where it comes from, the holders, the line in order and the last green runs. `--json` gives the same as a versioned object | Allowed                      |
| `queue limit`  | Records N in `modules.harness.tests.maxConcurrentFullRuns` of `.saasfoundry.json`. `default` removes the key, which means one run at a time     | Asks: it writes the manifest |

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

When `ci.overflow` is set in `.saasfoundry.json`, the executor may send the jobs of the local CI to the repository's runners when this computer is loaded. That is documented with
[the workflow system](../guide/workflow-system.md); the queue does not change it.

## Exit codes

| Code | Meaning                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `N`  | The command's own exit code, passed through by `queue run`                                                              |
| `75` | No slot came in time (`--wait`), or none was free under `--no-wait`: the holders are named, and a retry keeps the place |
| `1`  | The queue cannot be used: not a Git checkout, an unwritable queue directory, a bad argument, or no command after `--`   |

## Examples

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
