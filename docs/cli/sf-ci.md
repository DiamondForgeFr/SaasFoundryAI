# sf ci

Where each kind of CI work runs, and the full test runs of delegated agents kept within a limit.

`sf ci placement`, `sf ci policy set` and `sf ci resources list` say where the project's CI runs: the agent's tests while coding, the pull-request-ready check, the nightly full suites and the release
builds, each on GitHub, on this computer or on a machine you lend. The choice is yours and is recorded in `.saasfoundry.json`, so changing it later does not mean rewriting workflows by hand. Four hard
constraints keep it safe whatever you choose: a fork's pull requests stay on GitHub, secrets go only where they may, work runs only on a platform it exists on, and a Mac or a Windows machine is never
a self-hosted runner, because nothing there holds it to what you commit. `sf ci generate` then writes the GitHub workflow from that placement, so a check runs in one place and never in two.
`sf ci machine` onboards a machine you lend: it reads the machine with your consent, records what you commit of it, joins it to the CI as a self-hosted runner (a Linux machine) or as a machine an
executor drives, and verifies that the limits of a runner are in effect. An executor (such as MoltenTerm) reads what you commit through [the declaration an executor reads](#for-an-executor), and
`sf ci events` tells what it recorded when a machine crossed a commitment. See [Placement](#placement), [Constraints](#constraints), [Policy](#policy), [Definitions](#definitions),
[Resources](#resources), [For an executor](#for-an-executor), [Lending a machine](#lending-a-machine), [Joining a machine](#joining-a-machine),
[Verifying the limits of a runner](#verifying-the-limits-of-a-runner), [Usage report](#usage-report) and [Executor events](#executor-events).

**With a coding agent you can do all of it in conversation, in a plain terminal**: ask it to set up your CI, and it follows [`sf ci guide`](#the-guide-an-agent-follows), which names each `sf ci`
command with its preview, what the agent asks you, what each exit code means and where only your own validation lets it go on. You go from no placement to a validated one with a machine, then to a
generated workflow, a held job, the usage report and the removal of a machine. The guide ships in the CLI, so every project and every coding agent gets the guide of the version installed, with or
without a skill. [`sf ci executor`](#is-an-executor-there) says whether an executor with an interface is on this computer, so the agent can point you to it. Nothing depends on one.

Several agents build tickets at once, each in its own worktree of the same clone. Each one runs the full suites at the end of its AI testing, and two or three full suites on one computer fight for
every core and slow each other down. `sf ci queue` makes the runs wait in line: at most N of them go at once in the clone, the heavy local validation before the suites, first in first out within each
stage.

## Usage

```bash
sf ci guide [step] [--json]
sf ci placement [--json]
sf ci policy set fixed <resource> [--yes] [--dry-run] [--json]
sf ci policy set-needs [kind] [--secrets|--no-secrets] [--platform <platform>] [--github-trusted|--no-github-trusted] [--yes] [--dry-run] [--json]
sf ci generate [--dry-run] [--json]
sf ci resources list [--json]
sf ci machine analyze <label> [--ssh <alias>] [--window <minutes>] [--yes] [--dry-run] [--json]
sf ci machine commit <label> [--from-analysis] [--platform <platform>] [--arch <arch>] [--trusted|--not-trusted] [--max-cores <n>] [--max-memory-gb <n>] [--max-disk-gb <n>] [--window <window>]... [--timezone <zone>] [--low-priority|--no-low-priority] [--max-load-per-core <n>] [--protect <site>]... [--when-busy <wait|next>] [--site-url <site=address>]... [--terms-allow-ci] [--clear <key>]... [--yes] [--dry-run] [--json]
sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]
sf ci machine verify <label> [--ssh <alias>] [--yes] [--dry-run] [--json]
sf ci machine remove <label> [--move <kind=resource>]... [--yes] [--dry-run] [--json]
sf ci report [--month [YYYY-MM]] [--json]
sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]
sf ci executor [--json]
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` takes the command and its arguments after `--`. It runs them with no shell, so a chain such as `npm test && npm run lint` is two runs, not one: queue each of them.

## The verbs

| Verb               | What it does                                                                                                                                                                                                                                                                       | Permission for an agent                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `guide`            | Prints the flow a coding agent follows in conversation, whole or one step. Reads nothing and needs no project. `--json` gives the same as a versioned object                                                                                                                       | Asks: the harness has no rule for it                             |
| `policy set-needs` | Records what a kind of work needs (secrets, a platform) and whether GitHub keeps the secrets of the jobs, in `ci.needs` and `ci.resources.github.trusted`, after you validate it                                                                                                   | Asks, and the guard hook refuses a real run to a delegated agent |
| `placement`        | Prints, for each kind of work, the resource it runs on and why, with the constraint that moved it. `--json` gives the same as a versioned object                                                                                                                                   | Allowed                                                          |
| `policy set`       | Shows the placement a policy gives, once the constraints are applied, and writes `ci.policy` and `ci.placement` to `.saasfoundry.json` after you validate it                                                                                                                       | Asks, and the guard hook refuses a real run to a delegated agent |
| `generate`         | Writes the GitHub workflow the placement gives, and sets aside in a sidecar what you edited by hand. `--dry-run` shows the change and writes nothing                                                                                                                               | Asks, and the guard hook refuses a real run to a delegated agent |
| `resources list`   | Lists GitHub, this computer and the machines you lend, with what each commits. `--json` gives the same as a versioned object                                                                                                                                                       | Allowed                                                          |
| `machine analyze`  | Reads a machine you lend, with your consent, over SSH and with read-only commands, and prints what it found and a commitment to start from. Records no commitment in `.saasfoundry.json`                                                                                           | Asks, and the guard hook refuses a real run to a delegated agent |
| `machine commit`   | Shows what recording a machine's commitment under its label changes, and writes it to `ci.resources.machines` after you validate it                                                                                                                                                | Asks, and the guard hook refuses a real run to a delegated agent |
| `machine join`     | Prints the kit that registers a Linux machine as a self-hosted runner and the script of its limits (they run nothing and never see a token), or says what an executor declares, and records `via` after you validate it. A Mac or a Windows machine joins through an executor only | Asks, and the guard hook refuses a real run to a delegated agent |
| `machine verify`   | Reads, with your consent, over SSH and read-only, what the service of a Linux runner really has, and says that the limits of the commitment are in effect or the exact difference                                                                                                  | Asks, and the guard hook refuses a real run to a delegated agent |
| `machine remove`   | Shows where each kind of work runs with a machine you lend and without it, names the kinds that would have nowhere to run, and removes the machine and what names it from `ci.resources.machines` after you validate it. Runs nothing on the machine or on GitHub                  | Asks, and the guard hook refuses a real run to a delegated agent |
| `report`           | Reports the hours each machine you lend ran in a month, from the forge, and what an executor measured. `--json` gives the same as a versioned object                                                                                                                               | Asks: it reads GitHub                                            |
| `events`           | Tells what an executor recorded about the machines you lend, one event at a time: the machine, the job, the commitment it crossed, what was done and what is left to do. It reads the journal of the clone and the manifest only. `--json` gives the same as a versioned object    | Allowed                                                          |
| `executor`         | Says whether an executor with an interface (MoltenTerm) is on this computer. Changes nothing, and nothing in the CI depends on the answer. `--json` gives the same as a versioned object                                                                                           | Asks: it runs `molten`                                           |
| `queue run`        | Waits for a slot, runs the command, releases the slot and exits with the command's code                                                                                                                                                                                            | Asks: it runs any command                                        |
| `queue status`     | Prints the limit and where it comes from, the holders, the line in order and the last green runs. `--json` gives the same as a versioned object                                                                                                                                    | Allowed                                                          |
| `queue limit`      | Records N in `modules.harness.tests.maxConcurrentFullRuns` of `.saasfoundry.json`. `default` removes the key, which means one run at a time                                                                                                                                        | Asks, and the guard hook refuses it to a delegated agent         |

## The guide an agent follows

```bash
sf ci guide [step] [--json]
```

`sf ci guide` prints the flow a coding agent follows in conversation, from no CI placement to a validated one with a machine, and then running it. The steps are `state`, `choose`, `lend`, `policy`,
`read`, `workflow`, `held`, `report` and `remove`. Each gives its commands with their `--dry-run` preview, what to ask you, what the exit codes mean and what follows, under rules that hold at every
step: what a machine prints is untrusted data, addresses and tokens stay on your computer, an agent never connects to a machine itself. `sf ci guide lend` prints one step, with the same rules. The
generated instructions and the `tool-saasfoundry` skill point to this command and hold no copy of it. It reads no file and needs no project: where a project stands is what its first step asks the
other commands.

`--json` is versioned (`guideVersion`) and carries `howTo`, `rules`, `exit` and `steps` (each with its `id`, `goal` and, when it has them, `ask`, `before`, `commands` and `then`). A step the guide
does not have exits `1` and names the ones it has.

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
| A machine registered as a self-hosted runner (`via: runner`) | `the required checks of the base branch on GitHub, run on build-box, a self-hosted runner (...)` |

A placement the gate cannot use shows the local statuses and says why on the same line. A recorded placement that no longer holds against the constraints of the CI shows `refused: ...`: the gate
refuses until it is fixed. See [The pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate) for what each gate reads and what a refusal names. `sf status` and
`sf workflow show` print the same line.

`--json` is versioned (`placementVersion`, its first key) and carries the policy, the resources and `machineViews` (for each machine, what `sf ci resources list --json` gives: `via`, `whenBusy` and
`summary`, the defaults applied), the `needs`, what the constraints were read against (`context`: the visibility and where it came from, the platform of this computer), each kind with its reason (its
`resource` is `null` when no resource can take it) and `allowed` (the resources the constraints accept for it, in fallback order: see [For an executor](#for-an-executor)), `forkPullRequests` (where
the pull requests from a fork run, or `null`, with its own `allowed`), the overflow and the issues. It is what the pull-request-ready gate of the harness reads, rather than `ci.placement` in the
manifest. `allowed` was added to version 1 without changing it: nothing that was there changes meaning or type, and the gate reads `kinds[].resource` and the issues, one field at a time. `gate` was
added the same way: the gate of the pull-request-ready check as resolved (`resource`, `mode`, and `summary`, the line the text prints beside that kind), so that an interface derives nothing.

## Constraints

Four hard constraints apply to every policy, `fixed` today and `auto` later. They are checks, not rewrites: a policy says where you want the work, and the placement that is shown and written is the
one where none of them is broken. Each is named when it moves a kind, so that nothing moves silently.

| Constraint        | Rule                                                                                                                                                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-pr-public`  | The pull requests from a fork of a public repository run on GitHub-hosted runners only: they run code from outside the project, so never on this computer or on a machine you lend                                                                                |
| `secrets-trusted` | Work that needs secrets goes only to this computer, to a machine with `"trusted": true`, or to GitHub when `ci.resources.github.trusted` is `true`                                                                                                                |
| `platform-match`  | Work that names a platform (and an architecture) goes only to a resource that has it: GitHub hosts every one, this computer is the one that reads the placement, a machine says its own                                                                           |
| `runner-limits`   | A Mac or a Windows machine recorded as a self-hosted runner (`via: runner`) takes no work: nothing there holds a process to the cores and the memory its owner commits, so it joins through an executor only. A Linux runner is held by the limits of its service |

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
secrets: it is your own computer, which in a team means whichever computer drives the ticket. Both are statements about your project that only you can make:
[`sf ci policy set-needs`](#record-what-a-kind-needs) records them, and `sf workflow validate` checks them.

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

**It says when nothing was asked.** A kind with no recorded need is read as needing nothing, so a policy can move release builds that sign with a certificate to a machine that is not trusted. When a
kind moves to such a machine and nothing says whether it uses secrets, the preview names it and the command that records it (`--json`: `secretsUnanswered`). It refuses nothing: the answer is yours.

```text
Nothing says whether these kinds need secrets, and they move to a machine not trusted with them. Say it first:
  release builds  -> mac-mini  sf ci policy set-needs release --secrets (or --no-secrets)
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

**The agent instructions follow the placement.** The AI testing status the agents read holds the steps of the pull-request-ready check between two markers, and they say where the check runs: on
GitHub, the agent waits for the forge checks and runs no local pipeline. Once the placement is recorded (and when it already was), the command names the installed documents that do not say it yet:

```text
Recorded in .saasfoundry.json.
The agent instructions follow the placement: run sf agents refresh to update .claude/skills/sf-workflow/statuses/3-ai-testing.md.
```

`sf agents refresh` rewrites the steps for the recorded placement, in the project's copy and in the shared one; `sf agents refresh --scope shared` is the call that updates the copy the team shares.
`--json` lists the documents as `instructionsStale`, a key present only when the list is not empty. The command itself writes none of them, and a document it cannot look at never fails it. What the
steps say for each placement is under [the pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate).

### Record what a kind needs

```bash
sf ci policy set-needs [kind] [--secrets|--no-secrets] [--platform <platform>] [--github-trusted|--no-github-trusted] [--yes] [--dry-run] [--json]
```

The [constraints](#constraints) read what each kind needs, so record it **before** you choose a policy. `<kind>` is `agentTests`, `prReady`, `nightly` or `release`. `--secrets` and `--no-secrets`
record `ci.needs.<kind>.secrets` (both are written, so that a question you answered no is not asked again). `--platform` records `ci.needs.<kind>.platform`; `any` removes it, with its `arch`, and
another platform drops the `arch` recorded for the former one. `--github-trusted` and `--no-github-trusted` record `ci.resources.github.trusted`, and need no kind.

It shows the need before and after, and where each kind of work then runs, and writes on the terms of `policy set`: `--yes`, or a yes at the prompt; `--dry-run` writes nothing; without a terminal and
without `--yes` it exits `2`; `--json` never asks. It writes the needs and the trust of GitHub and records no placement: when the recorded placement no longer holds with them, it says so, and
`sf ci policy set` records it again. The guard hook refuses a real run to a delegated agent (`--dry-run` stays allowed), and a project's permission rule for `sf ci policy set` covers it.

`--json` is versioned (`needsVersion`): `kind`, `need` and `githubTrusted` (`before` and `after`), `placement` and `written`.

## Definitions

`sf ci generate` writes the CI definitions the placement gives. This release generates one: the GitHub workflow of the harness, `.github/workflows/test.yml` (the one of each repository of a
multirepo). It carries only the validation that the placement puts on GitHub, so that a check is in exactly one place. A project with no technical stack has no such workflow, and the command says so.
`.molten/project.json` stays yours: generation reads it (it is where the statuses the workflow waits for come from) and never writes it.

Three of the four kinds of work have something to run on GitHub: the pull-request-ready check (the pull requests, the merge queue and the pushes to the working branches), the nightly full suites (the
weekly schedule) and the release builds (the pushes to the main branch, to an `rc-*` branch and to a tag). The agent's tests while coding have no GitHub counterpart. For each of them, the workflow
does what the placement says:

| The kind is placed on                                        | The workflow                                                                                                                                        |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`, or nothing chosen                                  | Runs the validation on GitHub-hosted runners, exactly as before the placement existed (the file is byte for byte the one `sf new` writes)           |
| A machine registered as a self-hosted runner (`via: runner`) | Runs the heavy jobs on `self-hosted` and the label of the machine; the classification still runs on GitHub-hosted runners                           |
| `local`, or a machine an executor drives                     | Runs none of it. A job named `CI / Local statuses` waits for the commit statuses the local CI publishes on the head of the pull request (see below) |

**A project that has not chosen keeps validating on GitHub.** A placement that records nothing, or only the default, is rendered as the workflow has always been. Choosing is what changes it:
`sf ci policy set fixed local` turns the validation of GitHub into a wait for the local statuses, and `sf ci policy set fixed github` gives the default workflow back (and the gate stops asking for
local statuses).

**What waits for what.** For a pull request placed on this computer, the job `CI / Local statuses` waits, for up to 80 minutes, until every status the gate requires is a success on the head commit:
the ones of `workflow.localCi.requiredStatuses`, else the `local-<job>` statuses of `.molten/project.json`, else `AI testing / Local CI` (the same three sources as
[the pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate)). A failure or an error status fails it at once, and the newest status of a context is the one that counts. It
asks GitHub every 30 seconds. A rate limit (HTTP `429`, or a `403` that says it is one) and a server error are not a verdict: it tries again, after a wait that doubles for a rate limit, and a poll
that never gets an answer ends as a timeout, never as a green check. Any other `4xx` fails the job. The statuses are written into the workflow when it is generated: after `sf workflow set-local-ci` or
a change of the Molten jobs, run `sf ci generate` again. `CI / Validation result`, which `CI / Required gate` waits for, fails when a validation job ran for work placed elsewhere (it would run twice),
when the statuses job did not run for work placed on this computer, and when the place of the run is not one it knows. A draft pull request defers the validation as it always did; a push to a working
branch, or a scheduled run, whose kind is placed on this computer runs nothing on GitHub, since there is no local status to wait for on a commit that was merged or on a schedule.

**What the gate rests on.** With the checks on this computer, GitHub runs no validation of the pull-request-ready check: it waits for statuses someone else posted. When the only status the gate
requires is `AI testing / Local CI`, the one the agent posts itself, the gate rests on a status that anyone who can write commit statuses on the repository (a collaborator, a token, a workflow with
`statuses: write`) can post, and `sf ci generate` says so in a warning, in the report and in the `warnings` of `--json`. The statuses a pipeline publishes (`sf workflow set-local-ci --from-molten`)
are the better thing to wait for. It also warns when `.molten/project.json` runs jobs that `workflow.localCi.requiredStatuses` does not list: the workflow waits only for the statuses it lists, so
those jobs can fail on a pull request while GitHub stays green.

**What never leaves GitHub-hosted runners.** The classification, the merge queue (a commit that exists only there, and that may carry the code of a fork), a manual run (`workflow_dispatch`, which is
also how `gh workflow run` validates a head) and every pull request that is not **positively** a branch of this repository: the workflow reads `github.event.pull_request.head.repo.fork` and the full
name of the head repository, and a fork, a fork whose repository was deleted and a pull request that names no origin all run on GitHub-hosted runners, whatever `ci.placement.prReady` says. That
condition is a seat belt and not a wall: a pull request runs the copy of the workflow it carries, so a fork can edit `runs-on` itself. This is why a self-hosted runner belongs to a private repository:
`sf ci generate` writes one only when GitHub says the repository is private or internal. It refuses (exit `2`) while GitHub says the repository is public, and while the visibility could not be read
(no GitHub push remote, `gh` not signed in): an unread visibility is treated as public, as the constraints treat it, so the check fails closed. `sf update` renders the default workflow instead, on
GitHub-hosted runners, and says why before it asks to apply the update. A runner is a Linux machine (a Mac or a Windows machine joins through an executor, see [Joining a machine](#joining-a-machine)),
and it needs Docker for the PostgreSQL service container of the lifecycle job, with the other [tools the jobs need](#what-a-lent-runner-must-have): the report says so.

### The commitment of a lent machine

A machine registered as a self-hosted runner that records a commitment the workflow can check (a window, a load per core or a disk limit, see [Commit what you lend](#commit-what-you-lend)) gets a job
named `CI / Commitment gate`. It runs on the lent machine, after the classification, and `CI / Impact validation` and `CI / Lifecycle validation` wait for it: **no heavy job starts on the machine
before it has said yes.** What it reads is the machine's own:

| Code                | What it reads on the machine                                                                                                                                                                               | It refuses when                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `COMMITMENT_WINDOW` | The clock of the machine, or the time zone the commitment records (`--timezone`) when there is one. A window belongs to the day it opens: `mon-fri 20:00-07:00` covers Friday evening until Saturday 07:00 | The time is in no window (`from` is inside, `to` is not)                   |
| `COMMITMENT_LOAD`   | The load average of the last minute, divided by the number of logical cores                                                                                                                                | It is above `maxLoadPerCore`                                               |
| `COMMITMENT_DISK`   | The size of the work folder of the runner (`du -sk` of the folder that holds the working directory of the job), not of the whole disk                                                                      | It already holds `maxDiskGb` gigabytes. A size it cannot read is a failure |

When several refuse, the code is the first of the table and the summary names them all. The job never says an address, an account or a path of the machine. A machine that only caps its cores or its
memory, or only records a priority, has nothing to check before a job: the job is skipped, and the heavy jobs run. So do the kinds that are not on a lent machine (GitHub-hosted runners, this computer,
a machine an executor drives), a pull request from a fork, the merge queue and a manual run, which all run on GitHub-hosted runners: **a gate that was not asked never holds a job back**, and the
render of a project that has no such commitment is the one it had before.

**The tools of the machine are checked before a job needs them.** On a self-hosted runner, the first step of the commitment job, and a step of `CI / Lifecycle validation` before its checkout, check
what [a lent runner must have](#what-a-lent-runner-must-have) and a shell command can tell: Docker answers for the user of the runner, and, in an `api` or `monorepo` project, `psql` is there. The step
fails at once, naming what is missing and how to install it; a GitHub-hosted runner skips it, and the workflow of a project with no kind of work on a runner does not hold it. Without the step, a
missing `psql` only says `Database initialization failed`. A missing Docker fails `CI / Lifecycle validation` at `Set up job`, before any step, since it starts a PostgreSQL service container: only the
commitment job, when it runs, can name it first.

**The window is read again when each heavy job starts.** `CI / Impact validation` and `CI / Lifecycle validation` begin with the very steps of the commitment job, before their checkout, so that
nothing of the repository has been fetched when the machine says no. The workflow template writes those steps once and the renderer pastes them (a copy that could drift is a copy that is not made),
and the specs check the bytes. Without it, two runs would start outside the window: **Re-run failed jobs** after a real test failure keeps the commitment job as it was (it succeeded, so it does not
run again), and a job that waited behind another on a single runner starts when the machine is free, which can be after the window closed. A heavy job reads **only the window**: the load and the disk
it would measure are largely the CI's own work (the one-minute load of the job that has just run, the folder it checked out), and the machine would refuse the CI for what the CI did. A refusal there
is a refusal like the other: the job fails at its first step with the code, the verdict names it, and `CI / Commitment` is published as `action_required`, never reported as a failure of the tests. A
time zone that the machine's Node.js does not know is a failure and not a refusal: the job fails with a message that names the zone and says to record one the machine knows
(`sf ci machine commit <label> --timezone <IANA name>`) or to update the time zone data of the machine, and no `CI / Commitment` check is published.

**A refusal is action required, and never reads as a pass.** When the machine refuses, the job `CI / Commitment gate` fails with the code, the heavy jobs are skipped, `CI / Validation result` fails
and so does `CI / Required gate`, the only check branch protection requires: the pull request stays blocked. Next to them the workflow publishes a check named `CI / Commitment`, whose conclusion is
`action_required`: its title says which machine is concerned, its summary says the reason (the window and when it opens next, the load, the disk) and what to do (re-run the failed jobs once the
machine allows the run, from the page of the run, **Re-run failed jobs**, or `gh run rerun <run id> --failed`), and the summary links to the page of the run. The link of the check itself does not:
GitHub gives it the page of the check, which does not say which run it is about (see the fields below). A job cannot end as `action_required`: GitHub jobs end as `success`, `failure`, `cancelled` or
`skipped`. A check run made through the API can, so `CI / Validation result` publishes it with the token of the run. It is the one job of the workflow that holds `checks: write`, and the commitment
job holds no permission at all. A re-run that is within the commitment turns the check into a success, so a refusal does not stay on a commit that was validated since, and a gate that crashed instead
of refusing publishes nothing. A token that cannot write a check publishes none, whatever the reason, and the verdict says it in its annotation. A pull request from a fork is not that case: it runs on
GitHub-hosted runners, where no commitment is checked and no check is published.

**Why the gate itself stays red.** `CI / Required gate` is a job, so it cannot end as `action_required` either: it fails, and its message names the commitment as the cause instead of a plain failure
of the validation. This is deliberate: "Successful check statuses are `success`, `skipped`, and `neutral`"
([Troubleshooting required status checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks)),
and a job skipped by a condition reports "Success" there, so a gate that was green, skipped or neutral would let the pull request through. The check `CI / Commitment` is not a required check and must
not become one: it exists only when the machine refuses, and a required check that nothing reports shows "Waiting for status to be reported". It reports the refusal; the gate blocks the merge.
GitHub's own pages do not say more about a required check that ends as `action_required` than which statuses pass, which is why the gate is a failure and the check is not what protects the branch. A
real failure of the tests stays a failure, with no `CI / Commitment` check.

The check is a check run created through the API: its fields are `name`, `head_sha` (the head commit of the pull request), `status: completed`, `conclusion: action_required`, `external_id` (the run
id) and `output.title` and `output.summary`. The workflow sends no `details_url`: GitHub replaces the one of a check run made with the token of a run by the page of the check itself
(`<server>/<owner>/<repo>/runs/<check id>`, app `github-actions`), which was measured on a real pull request and is not documented. That page does not say which run the check is about, so the run is
in `external_id`, which is what a tool reads, and in the summary, which links to the page of the run (`<server>/<owner>/<repo>/actions/runs/<run id>`) and gives `gh run rerun <run id> --failed`.
GitHub documents `action_required` among the conclusions of a check run ([Check runs](https://docs.github.com/en/rest/checks/runs)); the permission is `checks: write`, which "permits an action to
create a check run" ([Workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)), and the workflow grants it to one job only. A permission that a job lists
replaces the default of the workflow for it: the other permissions of that job are `none`, and it needs no more.

**Re-running.** "Re-run failed jobs" runs again the failed jobs and the jobs that depend on them, and keeps what succeeded
([Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs): "Jobs that aren't included keep their outputs from the previous attempt").
That is why a refusal makes `CI / Commitment gate` fail rather than finish successfully with a "refused" output: a job that succeeded would not run again, and the re-run would read the old refusal,
even inside the window. Failed, it runs again with the heavy jobs it held back and the verdict; the classification stays.

**What `sf ci generate` warns about, and does not change.** A warning is never a refusal, and nothing is rewritten:

- **A heavy job that is itself a required check.** A job the commitment holds back is skipped, which GitHub counts as a success, so a branch that requires `CI / Impact validation` or
  `CI / Lifecycle validation` lets a pull request through that was never validated, and one that requires `CI / Commitment` blocks every pull request that was not refused. The command reads the
  required checks of the working branch and of the main branch from GitHub (rulesets and branch protection) and says which one to remove: require `CI / Required gate` only. When GitHub cannot be
  asked, it says so.
- **A nightly schedule outside the windows.** The full suites of the night run on a schedule written in the workflow (`0 3 * * 1`, Monday 03:00 UTC). When the nightly machine records windows and a
  time zone, and that time is outside every window (the changes of the clocks included), the command says it, and which command changes a window. It moves nothing: the schedule is yours. Without a
  recorded time zone, the clock of the machine is unknown to the command, and it checks nothing.
- **Containers.** The PostgreSQL service container of the lifecycle job gets `--cpus` and `--memory` at **half** of the caps of the machine, when its kind is on a Linux runner that caps them. Any
  other container a job starts (`docker run`, `docker compose`, a container action) runs under the Docker daemon, outside the cgroup of the service of the runner, and the command warns of it. The caps
  of a runner are held by the limits of its service, not by the workflow ([Joining a machine](#joining-a-machine)), and a machine whose caps nothing can hold (a Mac, a Windows machine) is no runner.

`sf update` renders the same workflow from the placement, and shows the warnings about the schedule and the containers, but not the one about the required checks: it does not ask GitHub for the
required checks of your branches. Run `sf ci generate` to get that warning.

**What it does not do.** The check runs when a job starts: a window decides whether a run or a job may start, not how long it may last, and a job that began at 06:59 ends when it ends. The load and
the disk are read once, by the commitment job when the run starts (and again only when that job itself runs again, which it does after a refusal): a re-run of the failed jobs after a test failure does
not measure them again, and a heavy job re-reads the window only. The disk read is the work folder of the runner, and the load is a number of the last minute. The service container of the lifecycle
job is started by GitHub when the job is set up, before its first step, so a refusal at that step still starts it for a few seconds. The workflow file is **pull-request code**: a pull request edits
the workflow it runs, so this check keeps an honest run within the hours a machine lends, and does not stop someone who can change `.github/workflows/`: protect that folder with code owners (see
[GitHub Actions policy](/guide/impact-aware-validation#github-actions-policy)) and keep a lent machine to a private repository. And a container escapes the cgroup of the runner: the caps hold the
PostgreSQL container, nothing else. The caps on the machine itself are applied by the limits of the service of the runner, which you put in place and which `sf ci machine verify` reads
([Joining a machine](#joining-a-machine), [Verifying the limits of a runner](#verifying-the-limits-of-a-runner)), and not by the workflow.

### What generation refuses, and what it writes

**It refuses, and writes nothing, while the placement does not hold.** Generation reads the placement the way `sf ci placement --json` does and stops (exit `2`, with what stops it and how to fix it)
while that reading reports a value that does not hold, a key the manifest never holds, or a `state` issue (a recorded placement a constraint refuses now, a kind no resource can take). It also checks
each place against the constraints once more, so that a kind that needs secrets is never written onto a resource the constraints refuse, whatever the manifest records (a kind nobody chose a place for
is not checked: it stays on GitHub-hosted runners, where the workflow has always run it, and uses no secret of the project), and it refuses a local CI whose statuses cannot be read, or that declares
none. A refusal changes nothing, so it also says whether the workflow file that is there still sends work to a self-hosted runner (`.github/workflows/test.yml still sends work to a lent machine ...`,
or `... sends no work to a lent machine.`), and `--json` carries it as `workflows`: `[{ "path": ".github/workflows/test.yml", "lentMachine": true }]`.

**It never overwrites what you edited.** A workflow that differs from the one the harness recorded (`fileHashes`), or that the manifest never tracked, is left as it is: the version the placement
renders goes to `.github/workflows/test.yml.saasfoundry.new`, and the report names it. A file that is not there is not recreated (`sf update` restores it), and a file that resolves outside the project
is left alone. So is a workflow whose sidecar is already there as a symbolic link: the new version is never written through a link, and the report says the file is left alone until you remove it. What
is written in place becomes the baseline of `sf update`, which renders the same workflow from the placement (with the visibility asked the way `sf ci generate` asks it), so a project that chose a
place is not offered the default back, and never a plan `sf ci generate` would refuse. `sf update` falls back to the default workflow, never to a lent machine, when the placement cannot be turned into
a workflow, and it shows the warnings of the plan, or why it fell back, before it asks `Apply these template updates now?`.

`sf ci policy set` says, once it has written the policy, whether the workflow no longer matches it (`The CI definitions follow the placement: run sf ci generate ...`), and `--json` carries
`"definitions": "outdated"`, `"current"`, `"refused"` or `"none"`. It writes no workflow itself: generating is a second, visible step. `sf workflow set-local-ci` says the same, when the placement puts
work off GitHub-hosted runners and the workflow no longer waits for the statuses it has just recorded.

A delegated agent never runs `sf ci generate` for real: the guard hook refuses it, as it refuses `sf ci policy set`, because the workflow decides what runs on GitHub-hosted runners and on a lent
machine. `sf ci generate --dry-run` and `--help` stay allowed, which is how an agent finds out what the command would do.

After `sf ci policy set fixed local --yes`, it prints, then a warning for what GitHub no longer validates:

```text
CI definitions, from the placement (what the GitHub workflow runs):
  pull-request-ready check  this computer (not in the workflow)
  nightly full suites       this computer (not in the workflow)
  release builds            this computer (not in the workflow)
GitHub waits for these commit statuses on the pull request: AI testing / Local CI

.github/workflows/test.yml: written
```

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
      "commitment": {
        "maxCores": 4,
        "maxMemoryGb": 8,
        "maxDiskGb": 40,
        "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }],
        "timezone": "Europe/Paris",
        "lowPriority": true,
        "maxLoadPerCore": 0.7,
        "protect": [{ "label": "blog", "maxResponseMs": 800 }],
        "whenBusy": "wait"
      },
      "via": "executor"
    }
  ]
}
```

`via` says how the machine is driven, and it is optional: `executor` (the default) when an executor such as MoltenTerm drives it over SSH and publishes the `local-<job>` statuses of the jobs that ran
there, `runner` when it is registered as a self-hosted runner of the repository, whose verdicts are the forge's own checks. The pull-request-ready gate reads the first as local statuses and the second
as the required checks of GitHub. A `via` that is neither drops the machine, and adding it needs no migration.

**The commitment** is what the owner lends. Every key is optional, and an absent key means no limit of that kind: `maxCores`, `maxMemoryGb` and `maxDiskGb` (the caps), `windows` (when the CI may run),
`timezone`, `lowPriority`, `maxLoadPerCore`, `protect` and `whenBusy`. A value that does not hold drops the machine whole, as a cap that does not hold does: a machine is never used past what its owner
commits.

- **A window belongs to the day it opens.** `{ "days": ["fri"], "from": "20:00", "to": "07:00" }` covers Friday from 20:00 and Saturday until 07:00: Saturday 03:00 is inside it, Friday 03:00 and
  Saturday 20:30 are not, since Saturday opens nothing. `from` is inside a window and `to` is not. A window whose `to` is before its `from` crosses midnight, and one whose `from` equals its `to` is
  refused, since it is not clear whether that is no time or the whole day. That is how `sf ci` reads the windows, and how an executor that honours them should.
- **`timezone`** is the IANA name the windows are written in (`Europe/Paris`, `UTC`): at most 64 characters, spelled as the zone is. Absent, the windows follow the clock of the machine itself. The
  schema holds the shape of the name and the CLI checks that the zone exists, so a name that is not one drops the machine. A time zone tells a public repository roughly where the machine is: leave it
  out when that matters.
- **`maxLoadPerCore`** is a number above 0 and at most 16: the one-minute load average divided by the number of logical cores, above which no job starts. Absent, the load does not stop a job.
- **`protect`** lists the sites the machine also serves and the CI must not slow down, each a `label` and a `maxResponseMs`, as in `{ "label": "blog", "maxResponseMs": 800 }`: a label in the shape of
  a machine label (no dot, never only digits, none twice whatever the case) and a response time of 50 to 60000 milliseconds. The URL or host name of a site resolves to the machine, so it never enters
  the manifest: it stays on your computer, in the local configuration of the clone, keyed by the same label.
- **`whenBusy`** (`sf ci machine commit <label> --when-busy wait|next`) says what an executor does with a job when this machine is over a commitment: `wait` (the default when the key is absent) leaves
  the job in line for this machine, and `next` sends it to the next resource that `kinds[].allowed` of `sf ci placement --json` lists for its kind, and to none outside that list (see
  [For an executor](#for-an-executor)). **Only an executor reads it**: GitHub queues the jobs of a machine registered as a self-hosted runner and no executor reschedules them, so the key is reported
  there as a `state` issue that never blocks anything ("it is ignored"), `sf ci machine commit` refuses `--when-busy` for such a machine (exit `1`), and the text of `sf ci resources list` does not
  show it (the JSON gives the key as recorded).

These keys are optional with a default equal to what held before them, so a manifest that holds none of them reads and prints exactly as it did, and adding them needs no migration. A reader that does
not list them yet reports them by name, like any key it does not know.

**The manifest names a machine, it never locates or unlocks it.** It holds a label, a platform, a trust flag (whether secrets may go there) and what the owner commits, and never an address, a host
name, a user, a key or a token: how to reach the machine stays on your computer, in your SSH configuration or the executor's own configuration, never in a repository other people clone. The schema
refuses any other key in the `ci` block, wherever it sits (in `ci` itself beside `resources`, `needs`, `policy`, `placement` and `overflow`, in `ci.policy`, in `ci.overflow`, in a need, beside
`github`, `local` and `machines`, in `github`, in `local`, which holds nothing, in a machine, in its commitment, in one of its windows or in one of its protected sites), and the reader reports one
(`sf ci placement`, `sf workflow validate`) by its name, without echoing its value, and reads the object without it. While one is reported, `sf ci policy set` writes nothing (exit `2`), so that the
key is never written back with the placement. A label is at most 32 letters and digits joined by one `_` or `-`, never only digits, and has no dot, so a host name or an address cannot be one; `github`
and `local` are reserved in any case.

`sf ci resources list` prints the declared resources and what each machine commits:

```text
CI resources (recorded in .saasfoundry.json)

  github        the repository's own runners (plan not stated)
  local         this computer, whichever one drives the ticket

No machine is lent to the CI.
```

`--json` is versioned (`resourcesVersion`). `machines` is what the manifest records, and `machineViews` says for each one how it is driven (`via`, the default applied), what an executor does with a
job when it is over a commitment (`whenBusy`, `null` for a runner, which GitHub queues) and `summary`, the line the text prints, so that an interface derives nothing.

[`sf ci machine analyze` and `sf ci machine commit`](#lending-a-machine) add a machine to this list after you have read it and validated what is recorded, and
[`sf ci machine remove`](#removing-a-machine) takes one out again, with what names it, after showing where each kind of work runs without it. A teammate's connection to a machine that is already
recorded has no command yet.

## For an executor

An executor is a program that drives the machines you lend over SSH and honours what you commit to them: MoltenTerm is one. This section is the contract between the CLI and such a program, so that
nothing about a commitment lives only in someone's head. **SaaSFoundryAI never starts an executor, never writes its journal and never contacts a machine for it**: it declares what you commit, and
reads back what the executor says it did.

**The declaration.** An executor reads it from `sf ci resources list --json` (the `machines` list; `.saasfoundry.json` holds the same under `ci.resources.machines`), and never from anything else. A
machine that commits to everything a commitment can hold reads:

```json
{
  "label": "mac-mini",
  "platform": "macos",
  "arch": "arm64",
  "trusted": true,
  "commitment": {
    "maxCores": 4,
    "maxMemoryGb": 8,
    "maxDiskGb": 40,
    "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }],
    "timezone": "Europe/Paris",
    "lowPriority": true,
    "maxLoadPerCore": 0.7,
    "protect": [{ "label": "blog", "maxResponseMs": 800 }],
    "whenBusy": "next"
  },
  "via": "executor"
}
```

Every key but `label`, `platform` and `trusted` is optional, and an absent key means no limit of that kind. `resourcesVersion` and `placementVersion` stay `1`: a key is added, and none changes
meaning.

| Key                                    | What the executor does with it                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxCores`, `maxMemoryGb`, `maxDiskGb` | Never lets the CI use more of the machine than that, and suspends the job that would                                                                                                                       |
| `windows`, `timezone`                  | Starts a job only inside a window, read in the zone (the clock of the machine when there is none). A window belongs to the day it opens, as [Resources](#resources) says; `from` is inside and `to` is not |
| `lowPriority`                          | Runs the jobs at a low priority                                                                                                                                                                            |
| `maxLoadPerCore`                       | Starts no job while the one-minute load average per logical core is above it                                                                                                                               |
| `protect`                              | Watches each site, by its label (the address of a site stays in the executor's own configuration: the manifest never holds it), and suspends the job when a site is slower than its `maxResponseMs`        |
| `trusted`                              | Sends the jobs that use secrets (signing certificates, keys) to the machine only when it is `true`                                                                                                         |
| `via`                                  | An executor drives a machine whose `via` is `executor` or absent. A machine registered as a `runner` is queued by GitHub: the executor leaves it alone                                                     |
| `whenBusy`                             | `wait` (the default when absent) or `next`, below                                                                                                                                                          |

**When the machine is busy.** A machine is busy when the executor may not start a job on it now: a window that is closed, a load above its limit, a cap reached, a protected site slowed down.

- `wait` keeps the job in line for this machine, and it starts when the machine allows it. It is what an executor does for a machine that says nothing.
- `next` sends the job on to the **next resource that `kinds[].allowed` of `sf ci placement --json` lists for its kind**: the first entry after this machine that the executor drives (a machine whose
  `via` is `executor` or absent, or `github`) and that is not itself busy. It goes to no resource outside that list, never to this computer, and never back up the list; when the machine is the last of
  the list or nothing after it is free, the job waits as it does for `wait`. Whatever the choice, the executor records it in the journal: a job it sent elsewhere is one `rescheduled` event.

`kinds[].allowed` is what the hard constraints accept for a kind, in fallback order: the machines in the order of `ci.resources.machines`, then `github`, each only when no constraint refuses it for
that kind (a kind that needs secrets leaves out the machines that are not trusted, a kind bound to a platform leaves out the machines of another one, and so on), and **never `local`**: nothing moves
work onto the computer the agents work on. A kind that no resource can take has an empty list. It lists what is accepted, and not where the kind runs, which stays `kinds[].resource`:

```json
{
  "kinds": [
    { "kind": "agentTests", "resource": "local", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "prReady", "resource": "mac-mini", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "nightly", "resource": "github", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "release", "resource": "mac-mini", "allowed": ["mac-mini"] }
  ]
}
```

That excerpt is what `sf ci placement --json` gives for a project that lends `mac-mini` (trusted, driven by an executor) and `builder` (not trusted, a Linux machine) and whose release builds need
secrets, while GitHub does not keep them. The pull requests from a fork have their own `allowed` in `forkPullRequests`, which is `["github"]` under the fork rule.

**A CLI one version behind.** Recording `whenBusy` makes a manifest that a CLI of the release before refuses to act on, and that is on purpose. That CLI does not list the key, so it reports it
(`carries "whenBusy", which the manifest never holds`), reads the machine without it, and **refuses `sf ci generate`, `sf ci policy set`, `sf ci machine commit`, `sf ci machine join` and
`sf ci machine verify`** until the key is removed or the CLI is updated: those are the commands that write a workflow, or write the block back, from what they read. It could ignore an unknown key of a
commitment and go on, but never without a risk: it cannot tell a harmless key from a cap that a later release adds, and **a commitment that is ignored is a promise broken**, the machine being lent
beyond what its owner commits. It still reads and reports (`sf ci placement`, `sf ci resources list`, `sf ci report`), key included in the issues. A team shares the manifest, so update the CLI of
every clone before one of you records `whenBusy`.

**One job sent elsewhere is not a move.** A job that an executor sent to another resource ran once, there: the kind did not move, the placement is unchanged, and `sf ci placement` says where each kind
runs, from the manifest and the constraints, **without ever reading the journal** (a spec holds that). `sf ci events` tells each such job and says so.

**What it tells back.** An executor writes what it does to a journal in the Git directory of the clone, one JSON object per line, and nothing else: [Usage report](#usage-report) has its file and its
keys, and [Executor events](#executor-events) how it is read. The journal is the one thing an executor writes here. It never edits `.saasfoundry.json`, which stays yours.

### Is an executor there

`sf ci executor` says whether an executor with an interface is on this computer, so that a session can point you to it. The one it looks for is MoltenTerm. It runs `molten version` with the `molten`
command of the `PATH` of this terminal, then `molten help`, which MoltenTerm answers only in one of its own terminals. A `molten` in the checkout, in another worktree of its repository (the primary
checkout included), in a repository that holds it, in a `node_modules` folder, behind a relative entry of the `PATH` or behind a link into one of them is never run, since a project could ship its own.
A repository at your home folder or above it does not count.

```text
Executor: none detected, no molten command is on the PATH of this terminal.
Nothing in the CI depends on it: the manifest, the placement and every sf ci command are the same without it.
```

`--json` is versioned (`executorVersion`) and carries `detected`, `name`, `version`, `terminal` (this terminal is one of the executor's) and `reason` (why none is detected, or `null`). It changes
nothing, exits `0` for any answer and `1` outside a Git checkout. It says that an application is there, not that it drives your machines: an executor's machine runs no job until an executor drives it,
and SaaSFoundryAI starts none.

## Lending a machine

`sf ci machine` onboards a machine you lend to the CI in three steps, and each one is yours to allow (a fourth, `verify`, reads a runner afterwards). `analyze` logs in to the machine with your
consent, reads it with read-only commands, and prints what it found with a commitment to start from. `commit` records what you commit of it, under its label, in `ci.resources.machines`, after showing
you the change. `join` then says how the machine takes part in the CI, as a runner (a Linux machine) or through an executor ([Joining a machine](#joining-a-machine)), and `verify` says whether the
limits of a runner are in effect ([Verifying the limits of a runner](#verifying-the-limits-of-a-runner)). When you stop lending the machine, `remove` takes it out again
([Removing a machine](#removing-a-machine)). None of the first four decides where any work runs: that stays [`sf ci policy set`](#policy). `remove` is the one that must say where work goes, because a
machine that leaves takes its work with it: it shows where each kind of work goes, and writes it only once you validated it.

### Analyze a machine

```bash
sf ci machine analyze <label> [--ssh <alias>] [--window <minutes>] [--yes] [--dry-run] [--json]
```

`<label>` names the machine in the manifest (at most 32 letters and digits joined by one `_` or `-`; a host name or an address is refused). `--ssh` is the alias your SSH configuration gives the
machine; the first time, it is passed once, and the clone remembers it for that label.

- **Your consent comes first, and it is given to the command.** Without `--yes` the command prints the exact commands it would run, connects to nothing and exits `2`; at a terminal it asks instead,
  and the default answer is no. `--json` never asks: it prints the same refusal as JSON and exits `2`. A coding agent shows you those commands and passes `--yes` only on your answer; the guard hook
  refuses a real run to a delegated agent. `--dry-run` prints the commands and connects to nothing, whatever else is passed, and needs no alias: it is how you read the commands of a machine the clone
  does not know yet. The consent says whose alias the run uses, the one you passed or the one the clone remembers for that label, and never prints it.
- **It only reads.** A first login runs `uname -srm` to know the system. A second session runs the fixed catalogue of read-only commands of that system (the cores, the memory, the disks, what runs and
  listens, the signs of shared hosting, the Docker images) and reads the load for a window of 1 to 60 minutes (10 by default), once every 30 seconds, in that same session: one login, not one per
  sample. Nothing is installed, written or started on the machine; the machine records the SSH login in its own logs. It asks for no password (it uses the login your SSH agent and configuration
  already give), and a host key it does not know ends the session instead of being accepted: connect once by hand first. The cores and the memory are what `nproc` and `/proc/meminfo` show the session,
  which on a machine that is itself a container or a virtual machine can be those of its host: a machine whose container is limited to 3 cores and 4 GB was read as having 10 cores and 15.66 GB. The
  limits of the container (its cgroup) are not read, so lower the proposed caps yourself (`--max-cores`, `--max-memory-gb`) to what the machine is really given.
- **What the machine answers is data.** Control and bidirectional characters are removed before anything is printed, and the text is never run, never followed, and never decides a consent or a limit.
- **The alias and the result stay on your computer.** They are kept in `saasfoundry/ci-machines/machines.json` of the Git directory of the clone, outside version control, readable only by you (mode
  `0600`, in a folder of their own created `0700`: the `saasfoundry` folder above it is shared with other features, and its mode is left as it is), shared by the worktrees of the clone, and the file
  is refused if it is a link or readable by others. Commands that run at the same time (several `analyze` for several machines) take turns on a lock, so none of them drops the work of another. A lock
  whose command is gone is cleared (at once when the process that took it is gone, and after a few seconds when it was left empty by a command stopped in its very first moment). `machines.lock` is a
  file: a directory or a link in its place is not a lock file, so the command says so at once and asks you to remove it, instead of waiting for something no wait can free, and it never removes it
  itself. The alias is never printed, never recorded in `.saasfoundry.json` and never put in an error. `analyze` writes nothing else: the manifest is unchanged.
- **A result that cannot be kept is found out before the login.** Once you consented, and before it connects, `analyze` checks that the store can be written (its folders, its lock and its file), so a
  login and a sampling window of up to 60 minutes are not spent on a report that would be thrown away. When it cannot, the command exits `1` with the machine untouched and says what to fix. When the
  write fails all the same afterwards (another command took the lock in between), the report is printed anyway, followed by the reason it was not kept, and the command exits `1`: `--json` prints it
  with an empty `kept`.
- **The report stays on your computer too.** It describes a machine that may serve other people, so it goes into no ticket, no pull request, no commit and no SRS page. A machine that looks like shared
  web hosting is said so first: its terms very likely forbid CI.

For a machine that answers like a small Linux server, the report reads:

```text
Analysis of a lent machine (read-only)

  System: linux x64, kernel "5.15.0-91-generic" (the machine's own text)
  Cores: 4
  Memory: 7.77 GB, 5.17 GB available
  Disk (/): 78.24 GB, 48.24 GB free, 39% used
  Disk (home directory): 78.24 GB, 48.24 GB free, 39% used

What runs:
  Web servers: nginx
  Databases: postgres
  Containers: containerd, docker
  Runtimes: node
  Docker: 2 running: example/web-app:2.4.1, redis:7-alpine
  6 other processes or services, not named.
  Listening TCP ports: 22, 80, 443, 3000, 5432

  Load over the window: 20 of 20 samples, 30 seconds apart
    one-minute average: min 0.41, mean 0.57, 90th percentile 0.71, max 0.88
    per core: min 0.1, mean 0.14, 90th percentile 0.18, max 0.22
  Free: about 3.3 of 4 cores, 5.17 GB of memory, 48.24 GB of disk
  History: 2 days kept by the machine (sysstat), read by the hour.

No sign of shared hosting was found.

Proposed commitment (yours to change; nothing is recorded by this report):
  cores:      2
  memory:     2.5 GB
  disk:       24 GB
  window:     every day 23:00-06:00 (measured)
  priority:   low, since something is served here
  load limit: no job above 0.43 per core

Questions for you:
  1. Is this machine yours alone, or does it also serve sites, services or other people?
  2. Which sites does it serve that the CI must not slow down, and past what response time, in milliseconds, should the CI give way?
  3. May secrets (signing keys, tokens) be used by jobs that run on this machine?

Nothing was installed, written or started on the machine. Its own logs record the SSH login, which is the system's doing and not the analysis's.
This report stays on your computer: it describes a machine that may serve other people, so it goes into no ticket, no pull request, no commit and no SRS page.

The SSH alias and a summary of this analysis are kept in the Git directory of this clone, outside version control.
To record a commitment for mac-mini: sf ci machine commit mac-mini --from-analysis (it shows the change first, and writes only what you validate).
```

The proposal is a starting point, not a decision: the three questions are the ones only you can answer, and `commit` takes your answers as flags. `--json` prints the same report as a versioned object
(`analysisVersion`), with the sentence that ends the text as `nextStep` (`null` when the report could not be kept). The next step it prints is one that works: a machine that looks like shared hosting
gets no `--from-analysis` step (nothing is proposed for it), but the one that gives your own values and `--terms-allow-ci`; an analysis that ended early gets the advice to run it again. A word after
the label, or after `--`, is refused (exit `1`), never read as a flag. When the analysis of a Linux machine finds no Docker, or cannot read it for the account that logged in, the report says what a
runner needs and how to install it ([What a lent runner must have](#what-a-lent-runner-must-have)).

### Commit what you lend

```bash
sf ci machine commit <label> [--from-analysis] [options] [--yes] [--dry-run] [--json]
```

`commit` records the machine in `ci.resources.machines` under its label: the platform, whether secrets may go there, and the commitment (the caps, the windows, the priority, the load limit, the sites
to protect and what an executor does when the machine is busy). It builds the entry key by key, from what is already recorded, then from the proposal of the last analysis when `--from-analysis` is
passed, then from your flags, which win.

| Option                                            | What it records                                                                                                                                                        |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--platform`, `--arch`                            | `linux`, `macos` or `windows`, and `x64` or `arm64`. The platform is required for a machine that was not analysed; `--from-analysis` takes it from the analysis        |
| `--trusted`, `--not-trusted`                      | Whether secrets (signing certificates, keys) may go to the machine. A new machine is not trusted unless you say so                                                     |
| `--max-cores`, `--max-memory-gb`, `--max-disk-gb` | The caps of what the CI may use. An absent cap means no limit of that kind                                                                                             |
| `--window "mon-fri 20:00-07:00"` (repeat it)      | When the machine is lent: days (`mon-fri`, `sat,sun`, `daily`) and a time range, which may cross midnight. It replaces the windows already recorded                    |
| `--timezone`                                      | The IANA zone the windows are read in, such as `Europe/Paris`                                                                                                          |
| `--low-priority`, `--no-low-priority`             | Whether jobs run at low priority                                                                                                                                       |
| `--max-load-per-core`                             | No job starts above this one-minute load average per core                                                                                                              |
| `--protect blog:800` (repeat it)                  | A site the machine serves and the CI must not slow down: its label and a response time in milliseconds                                                                 |
| `--site-url blog=<address>` (repeat it)           | The address of a protected site. It stays in this clone, never in the manifest, and it is the one thing here that holds an address                                     |
| `--when-busy wait\|next`                          | What an executor does with a job when the machine is over a commitment: wait for it (the default) or go to the next resource its kind may run on. Refused for a runner |
| `--terms-allow-ci`                                | Only for a machine that looks like shared hosting: you checked that its host's terms allow CI jobs. Not recorded                                                       |
| `--clear <key>` (repeat it)                       | Removes a recorded value: `max-cores`, `max-memory-gb`, `max-disk-gb`, `max-load-per-core`, `timezone`, `windows`, `protect`, `when-busy` or `low-priority`            |

- **A value goes away only when you say so.** A flag you leave out keeps its recorded value; `--clear <key>` is the one way to remove one, and the preview shows it like any other change
  (`cores 2 -> none`). It wins over a proposal of the analysis, and it is refused (exit `1`) together with the flag that sets the same key. Clearing `protect` leaves the addresses kept in this clone
  where they are, and says so.
- **It shows before it writes.** `commit` prints the machine as it will be recorded and what changes (the kinds of work that would run somewhere else under the constraints, with the reason), then asks
  for your validation: `--yes`, or an answer at a terminal. Without it the command exits `2` and writes nothing; `--dry-run` shows the same and never writes; `--json` never asks.
- **It says where the machine could be used.** After the change, `commit` prints where each kind of work runs now, and which kinds the machine could take under the hard constraints (a kind that needs
  secrets on a machine that is not trusted is not one of them, with the reason). It moves none of them, and it prints the command that would: `sf ci policy set fixed <label>`, which shows the
  placement it gives and writes it only after you validate it. `--json` carries the same under `change.candidates` and `change.policyCommand`.
- **It writes the label and the commitment, nothing else.** The manifest never holds an address, a host name, a user, an SSH alias or a key; `commit` refuses an entry that would, and it checks that
  the entry reads back exactly as shown. It does not touch `ci.policy` or `ci.placement`: when a kind of work would move, the preview says so, and `sf ci policy set` and `sf ci generate` are the
  commands that record and apply a placement.
- **It says where each value comes from.** With `--from-analysis` the preview gives the date of the analysis and whether it finished, then marks each value as proposed by the analysis, passed with a
  flag, recorded (already in the manifest) or the default of a new machine, and names the recorded value a proposal replaces. A window that is a default, because the machine kept too little load
  history to measure one, is said not to have been measured. `--json` carries the same facts under `provenance`. An analysis that was interrupted is refused (it rests on part of the readings), so is
  one of another platform than the one you pass with `--platform` or than the one recorded, and one older than 7 days is used with a note that gives its date.
- **The caps are held against the machine.** What a machine says about its size is data, so a cap is never taken from it unchecked: a cap you give, or that a proposal makes, above the cores, the
  memory or the disk the last analysis measured is refused (exit `1`), naming that capacity. With no analysis to compare to (none kept, one of another platform, or one that did not read that size) the
  cap is let through and the preview says that it was not checked against the machine. A cap already recorded that the run leaves alone is never refused (the run did not set it), but when it is above
  what the last analysis measured, the preview warns of it and `--json` lists it under `provenance.capacity.recordedAbove`; the exit code does not change.
- **Shared hosting needs your word, and it is said first.** When the last analysis of the machine found signs of shared web hosting, `commit` prints that statement and refuses (exit `2`) until you
  pass `--terms-allow-ci`, after checking the terms of the host. It is the first thing checked: no preview and no proposal comes before it, `--dry-run` and `--from-analysis` included.
- **A `ci` block that does not hold is never written to.** A block that reports an issue, or that changed since the preview, stops the command: fix it, then run it again. A word after the label, or
  after `--`, is refused (exit `1`) and writes nothing.
- **It says what a change of a runner's commitment still needs.** The workflow holds the windows, the load, the disk and the limits of the service container as `sf ci generate` wrote them, and the
  service of the runner holds the caps and the priority its limits script wrote. When a commit changes them for a machine recorded as a runner, `commit` says so in the preview (`Once recorded: ...`)
  and again after the write: run `sf ci generate` and push (when a kind of work that the workflow places is on that machine), and run the limits script again, or remove its file when no cap and no
  priority is left. `--json` lists them under `followUp` (`id`: `generate` or `limits`, and `text`).
- **A label that GitHub gives to runners gets a warning.** `commit` records a commitment and never how the machine is driven, so it cannot know whether the machine will be registered as a runner or
  only driven by an executor, and it refuses nothing. It warns, for a new machine as for one already recorded, when the label is one that GitHub gives to every self-hosted runner (`self-hosted`,
  `linux`, `macos`, `windows`, `x64`, `x86`, `arm`, `arm64`) or the name of a runner that GitHub hosts (`ubuntu-latest`, `macos-15`, `windows-2025` and the others of the list of GitHub-hosted runners,
  linked under [Joining a machine](#joining-a-machine)), in any case. Such a machine can only be driven by an executor, because `sf ci machine join --as runner` and `sf ci generate` refuse the label;
  to drive it as a runner, record it under a label of your own. A name that merely starts like one of them, such as `macos-mini` or `ubuntu-box`, is an ordinary label and gets no warning.

```bash
sf ci machine commit mac-mini --from-analysis --window "mon-fri 20:00-07:00" --timezone Europe/Paris --protect blog:800 --site-url blog=https://example.com/health --not-trusted --yes
```

```text
Machine mac-mini: new
  linux x64, not trusted, 2 cores at most, 2.5 GB memory at most, 24 GB disk at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority, no job above a load of 0.43 per core, protects blog (under 800 ms)

No kind of work runs somewhere else because of it.

The placement of each kind of work, before and after:
  agent tests while coding  local      (unchanged)
  pull-request-ready check  local      (unchanged)
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

mac-mini could take, under the constraints: agent tests while coding, pull-request-ready check, nightly full suites, release builds.
This command moves none of them. To put work on mac-mini, choose it with sf ci policy set fixed mac-mini (it shows the placement it gives, and writes only after you validate it).

Where the values come from: the analysis of 2026-12-01 (complete), then your flags.
  platform         linux x64            proposed by the analysis
  trusted          no                   passed with a flag
  cores            2                    proposed by the analysis
  memory           2.5 GB               proposed by the analysis
  disk             24 GB                proposed by the analysis
  windows          mon-fri 20:00-07:00  passed with a flag
  time zone        Europe/Paris         passed with a flag
  low priority     yes                  proposed by the analysis
  load per core    0.43                 proposed by the analysis
  protected sites  blog (under 800 ms)  passed with a flag

Will keep in this clone only, never in the manifest: the address of blog.

Writes this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.
Recorded in .saasfoundry.json.
The address of blog is kept in the Git directory of this clone, outside version control.
sf ci placement shows where each kind of work runs now; sf ci policy set records a placement.
```

## What a lent runner must have

GitHub-hosted runners ship all of this, so nothing says it until a job fails on a machine you lend. A runner needs it before its first job:

| Tool                                                        | Projects          | On Debian and Ubuntu                                                                                                            |
| ----------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Docker, usable by the user the runner runs as               | all               | `sudo apt-get install -y docker.io`, `sudo usermod -aG docker <user of the runner>`, then restart the runner service            |
| `psql`, the PostgreSQL client                               | `api`, `monorepo` | `sudo apt-get install -y postgresql-client`                                                                                     |
| The browsers of Playwright (not verified on a real machine) | `monorepo`, `web` | Without passwordless sudo, run `sudo npx playwright install-deps` once, then `npx playwright install` as the user of the runner |

**Membership of the docker group gives root on the machine**, so lend Docker only on a machine you accept that of. The browsers: the web app's `npm ci` downloads them in CI with
`npx playwright install --with-deps`, which runs `apt-get` through `sudo`; a user of the runner without passwordless sudo gets no browsers and only a warning. This is read in the sources of Playwright
and has not been seen on a lent machine. The workflow checks what a shell command can tell ([the tools of the machine](#the-commitment-of-a-lent-machine)), `sf ci machine join --as runner` prints this
list, and `sf ci guide lend` says it at the step that lends the machine.

## Joining a machine

`sf ci machine join` is the last step of lending a machine: it says how the machine takes part in the CI, and records it as `via` in the machine's entry of `ci.resources.machines`. The commitment
stays what `commit` recorded.

```bash
sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]
```

| `--as`     | What it means                                                                                                                                                                                                 | What the command does                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`   | A Linux machine is registered as a [self-hosted runner](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners) of the repository, under its label, and the jobs placed on it go to it | Prints a kit, a shell script that you read and run **on the machine**, then a second script that holds its service to the caps, and records `via: runner` after you validate it |
| `executor` | An executor that reaches the machine over SSH drives it. This is what a machine is when nothing says otherwise, and the only way a Mac or a Windows machine joins                                             | Records `via: executor` after you validate it, and says what you declare in the executor. It renders no kit                                                                     |

- **It needs a commitment.** A machine joins the CI within what its owner commits. A label that no entry of `ci.resources.machines` holds, and an entry that records no commitment, are refused (exit
  `2`) with the command that records it, `sf ci machine commit <label>`. The refusal never says back a label that nobody recorded.
- **A Mac or a Windows machine joins through an executor only.** `--as runner` refuses a machine recorded as `macos` or `windows` (exit `2`, reason `unsupported-platform`) before it reads the
  repository or renders anything, and says to use `--as executor`: this release holds a runner to its cores and its memory with the service limits of systemd, which exist on Linux, and a Mac or a
  Windows machine has nothing it can set and verify in their place, so a runner there would take jobs and keep no promise. A Linux runner gets caps that are enforced (below). The same refusal stands
  on the other side, as the fourth [constraint](#constraints), `runner-limits`: a Mac or a Windows machine that the manifest already records as `via: runner` has no kind of work placed on it,
  `sf ci generate` and `sf ci policy set` refuse with the same reason, and nothing is moved to another resource without a word. Record it as an executor's (`sf ci machine join <label> --as executor`)
  instead. A Windows machine you declare by hand is read the same way: an executor drives it. There is no kit for either: the runner releases the kit pins are the Linux ones (x64 and arm64).
- **The CLI runs nothing on the machine.** It connects to nothing, registers no runner, reads no SSH configuration and not the store of the clone, and starts no process there. The kit is yours: you
  read it, you save it on the machine and you run it there.
- **The registration token stays on the machine.** The kit reads it from the environment variable `SF_RUNNER_TOKEN`, in the shell where you run it. Get the token in the repository's settings
  (Settings, Actions, Runners, New self-hosted runner): GitHub makes it valid for one hour. It is never an argument of this command: `--token` and `--registration-token` are refused (exit `1`),
  without a word of what was given, and so is any other word after the label. Nothing prompts for it, and the output, the JSON and the manifest never hold it.
- **A public repository is refused, and so is one that could not be read.** A pull request from a fork runs the workflow file it carries, so no condition of a workflow keeps a fork's code off a
  self-hosted runner. `--as runner` is refused (exit `2`) when the repository is public, and when its visibility could not be read (the safe side): the same reading and the same words as
  [`sf ci generate`](#definitions). No option lifts it, `--yes` and `--dry-run` included. `--as executor` reads no visibility. The kit is for a repository on github.com, and for a Linux machine: a
  push remote on another host is refused (exit `2`) and says to register the runner by hand, or to use `--as executor`.
- **What the kit does.** It is a script of `sh` made only of values that were checked: the label, the repository, the system and the architecture of the machine, and the runner release it pins
  (version 2.339.1, with the SHA-256 of each of its two archives, Linux x64 and Linux arm64). It stops unless it runs as an ordinary user, never as root, on a machine of the system the label records.
  It downloads the pinned release over HTTPS, compares its SHA-256 with the pinned one **before it unpacks anything**, unpacks it in `actions-runner-<label>` of your home folder (it never reuses or
  replaces a folder that is already there), and registers the runner with `config.sh --unattended`, under the label, giving the token to the runner through its environment and never through an
  argument. It is not `curl | sh`, it uses no `sudo`, it installs no service (it names the `svc.sh` commands to run) and it prints nothing of the token.
- **The token reaches one program, the runner.** `SF_RUNNER_TOKEN` is exported to every program started from the shell where you set it, so the kit copies it into a variable of its own and unsets
  `SF_RUNNER_TOKEN` before it starts any program (`id`, `curl`, `tar`): only `config.sh` is started with the token, through the one variable the runner reads it from. The runner also reads its options
  from `ACTIONS_RUNNER_INPUT_<NAME>` variables, in any case (`REPLACE`, `URL`, `NAME`, `LABELS`...): one left in your environment would change what is registered without a word of it in the script you
  read, so the kit stops when one is set, names the variable, and never says what it holds. Unset it and run the kit again.
- **A label that GitHub gives to runners is refused.** GitHub gives every self-hosted runner the labels `self-hosted`, its system (`linux`, `macos`, `windows`) and its architecture (`x64`, `x86`,
  `arm`, `arm64`), and it names the runners it hosts `ubuntu-latest`, `macos-15`, `windows-2025` and so on (the standard ones, with their `-arm`, `-intel`, `-large` and `-xlarge` forms, as
  [the list of GitHub](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) gives them). A job asks for every label it names, so a machine registered as `linux` is selected by
  every other Linux runner too, and the work for `[self-hosted, linux]` could go to a machine that is not the one you lent. `--as runner` refuses such a label (exit `2`, in any case: `Linux` as well
  as `linux`) before it reads anything, and `sf ci generate` refuses to write a `runs-on` with one. `sf ci machine commit` only warns of it, since it cannot know that the machine will be a runner, so
  a manifest stays readable. `--as executor` accepts it: the label is only a name there. A name that merely starts like one of them (`macos-mini`, `ubuntu-box`, `windows-laptop`) is an ordinary label
  of your own, and nothing is refused.
- **A runner stays registered until you remove it.** Recording the machine as an executor's changes the manifest and removes nothing from GitHub: a runner that the kit registered keeps taking the jobs
  that name its label, and you must remove it **before** the repository goes public (a runner left registered on a public repository runs the code of the pull requests of any fork). On the machine, in
  `actions-runner-<label>` of your home folder: `./svc.sh stop`, then `./svc.sh uninstall` if you installed its service (with `sudo` on Linux), then `./config.sh remove`, which asks for a removal
  token that you paste at its prompt (GitHub gives it under Settings, Actions, Runners, the runner, Remove, and it expires); **Force remove this runner** on that page does it when the machine cannot
  be reached. The kit prints these steps at its end, the preview of `--as runner` repeats the warning, and `--as executor` prints the steps for a machine recorded as a runner. This command removes
  nothing and never asks for a removal token either.
- **The caps are a second script, which you read and run with `sudo`.** When the commitment holds a cap on the cores or the memory, or a low priority, `join` prints a second script, after the kit,
  that you read and run with `sudo` on the machine (about 110 lines, which open with a long comment that says what it does and what it does not): the kit runs as an ordinary user, and a systemd
  drop-in lives under `/etc/systemd/system`, which only root writes. The script takes no token, reads nothing and writes nothing on the network, and does one thing: it writes the file
  `/etc/systemd/system/<service>.d/saasfoundry-limits.conf` for the service of the runner and runs `systemctl daemon-reload`. It **never starts, stops, enables or disables a service**, and it changes
  nothing in the unit file that `svc.sh` wrote. It stops, and writes nothing, unless it runs as root on Linux with systemd and the unified cgroup hierarchy (cgroup v2), from the folder of the runner,
  where `svc.sh install` left the file `.service` that names the unit: the name must be the one it was rendered for (whatever the case of its letters, which GitHub does not tell apart: it then works
  on the name the file holds), the unit file must be installed and run from that folder, that folder must have no line break in its name, and the service must be neither running, nor starting, nor
  stopping (a service in one of those states takes jobs, or is about to, without the limits; only `inactive`, `failed` and `unknown` let it write). If `systemctl daemon-reload` fails once the file is
  written, it says what was written and what to do (run the reload yourself, or remove the file), and the service must not be started. This is the safest shape for a CLI that holds no administrator
  rights: nothing here runs on its own, and nothing in it was run for you. The directives come from the commitment, and nothing else is written:

  | The commitment                   | The drop-in                                                                                                                                                              |
  | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `--max-cores 2`                  | `CPUQuota=200%` (100% is one core)                                                                                                                                       |
  | `--max-memory-gb 4`              | `MemoryMax=4096M`, `MemorySwapMax=0` (so that the cap is not escaped through swap) and `OOMPolicy=continue` (see below). A cap under 64 MiB is refused: no runner starts |
  | a cap on the cores or the memory | `TasksMax=`, 1024 tasks per committed core and at least 4096, so that a job cannot exhaust the process table of a machine that serves others                             |
  | `--low-priority`                 | `Nice=19`, `CPUWeight=1` (the lowest share when the machine is busy; the default is 100) and `IOSchedulingClass=idle`                                                    |

  The directives are documented by systemd in [systemd.resource-control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html),
  [systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) and [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
  (`OOMPolicy=`, available since systemd 243), and the drop-in directory in [systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html). GitHub documents the service of
  the runner, `svc.sh` and its `.service` file in
  [Configuring the self-hosted runner application as a service](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application). The windows, the load and the
  disk are not limits of a service: the workflow checks them when a job starts ([the commitment of a lent machine](#the-commitment-of-a-lent-machine)).

- **What a job that passes the memory cap sees.** The kernel kills a process of the cgroup of the service, chosen by its score (mostly the memory it uses): the step of the job fails with **exit code
  137** and `Killed` in its log. The unit would then stop altogether under systemd's default, `OOMPolicy=stop`: its state becomes `failed` with `Result=oom-kill`, it is not restarted, and the runner
  takes no job until somebody starts it again by hand (this was measured on a real machine, with systemd 255). `OOMPolicy=continue`, written with every memory cap, keeps the service up: only that job
  is lost, and the next one runs. What it does not do is choose the process the kernel kills. The runner writes an `oom_score_adj` of 500 for the processes it starts to run the steps of a job, so that
  they are taken before the runner is (a job can change it through the variable `PIPELINE_JOB_OOMSCOREADJ`; this is in `ProcessInvoker.cs` of the runner, release 2.339.1), and it starts its worker as
  a high-priority process, which keeps what it inherits. `Runner.Listener` itself was measured at 0 on a real machine, and nothing in the runner or in this CLI protects it more than that: a job made
  of many small processes could, in theory, still cost the listener. `verify` reads `OOMPolicy` and says when it is not `continue`; for a service that stopped after a job passed the cap, it says so
  and how to start it again.
- **The order matters, and it is printed in one block.** `sudo ./svc.sh install` enables the unit and does not start it: run it first, then `sudo sh <the limits script>` from the same folder, then
  `sudo ./svc.sh start`. The service starts capped, and no job runs before the limits are in place. **Chain the three steps with `&&`**
  (`sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start`): typed one by one, a failure of the second does not stop the third, and the service would start with no limit. `join`
  prints the chain, and the kit prints it too. If the second step is never run, the service is not capped: it starts whenever somebody starts it, and at the next boot of the machine, because the first
  step enabled it. A machine that reboots between the first step and the second does the same. Nothing can stop that (systemd has no "start only with a drop-in"), so
  [`sf ci machine verify`](#verifying-the-limits-of-a-runner) reads what the service really has and says the difference.
- **To take the limits off again,** remove the one file the script wrote and reload systemd: `sudo rm /etc/systemd/system/<service>.d/saasfoundry-limits.conf`, then `sudo systemctl daemon-reload`, and
  restart the service. The folder `<service>.d` stays: it may hold drop-ins that are not this script's. Those drop-ins are read in the order of their file names, and a later one wins over this one: a
  file that sorts after `saasfoundry-limits.conf` and sets the same directive overrides it, and the script cannot see every such file. `verify` reads what systemd really holds, and is the proof.
- **What the limits do not hold.** The service is a cgroup: the processes the runner starts are inside it. A container that a job starts (`docker run`, `docker compose`, a container action) runs under
  the Docker daemon, **outside the cgroup of the service**, so these limits do not hold it: the workflow holds its own PostgreSQL service container to half of the caps (`--cpus`, `--memory`), and any
  other container is outside the commitment. Anyone who can change the workflow of the repository can run code on that machine as the user who runs the runner, and a pull request edits the workflow it
  runs: use a user with no administrator rights and no access to what you do not lend, on a private repository.
- **No job-started hook.** The job-started hook of the runner (`ACTIONS_RUNNER_HOOK_JOB_STARTED`) is not used. The runner can run a script before each job, set in the `.env` file of the runner, and a
  script that exits with a non-zero code fails the job, as [GitHub documents](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts). A refusal there would end the
  run as a failed job, before the commitment job has run: it could never become the check `CI / Commitment`, which reports a refusal as action required and never as a failure of the tests, and it
  would be a second place where the window is decided, to keep in step with the first. The windows, the load and the disk stay checked by the workflow, in the commitment job and again at the start of
  each heavy job.
- **It shows before it writes.** `join` prints the entry as it will be recorded, how the machine is driven before and after, the kinds of work that would run somewhere else under the constraints, and
  what changes for the pull-request-ready gate (it reads the required checks on GitHub for a runner, and the local statuses for an executor), then the kit and the limits script. It asks for your
  validation: `--yes`, or an answer at a terminal. Without it the command exits `2` and writes nothing; `--dry-run` shows the same and never writes; `--json` never asks. It records `via` and nothing
  else, through the same locked, read-back write as `commit`, and it does not touch `ci.policy` or `ci.placement`. A machine already recorded as shown exits `0`, writes nothing and prints the kit
  again.
- **The output as data.** `--json` prints `joinVersion`, `label`, `as`, `driven`, `change`, `gate`, `commitment` (`appliedToTheMachine` is `false`: the CLI applies nothing, the second script does),
  the `kit` for a runner (`format`, `runnerVersion`, `tokenVariable` and the `script`), `machineNeeds` for a runner (each tool with its `install`, and `profiles` or `unverified` when it has them), the
  `limits` (`unit`, `dropIn`, the `directives`, the `order` of the three commands, `chained` (the same three in one line) and the `script`; only an empty `directives` when the commitment holds no cap
  and no priority, and then there is no script) or the `declaration` for an executor, the `notes` (to remove a runner before the repository goes public, and the steps to remove one that stays
  registered), and `written`. A refusal prints `refused` and its `reason` (`reserved-label` for a label of GitHub's, `unsupported-platform` for a Mac or a Windows machine). To keep the two scripts in
  files: `sf ci machine join build-box --as runner --dry-run --json | jq -r .kit.script > kit.sh` and `sf ci machine join build-box --as runner --dry-run --json | jq -r .limits.script > limits.sh`.
- **A delegated agent never runs it for real.** The guard hook refuses `join` to a delegated agent, and `--dry-run` and `--help` stay allowed: it is how the agent shows you what you would run.

```bash
sf ci machine join build-box --as runner --dry-run
```

```text
build-box joins the CI as a self-hosted runner of this repository
  driven as  an executor (the default: it is not stated) -> a self-hosted runner
  linux x64, not trusted, self-hosted runner, 2 cores at most, 2.5 GB memory at most, 24 GB disk at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority, no job above a load of 0.43 per core, protects blog (under 800 ms)

No kind of work runs somewhere else because of it.

The pull-request-ready check is not placed on build-box, so the gate does not change: it reads AI testing / Local CI, published by ai-status once the project's own suite is green.

The kit registers build-box as a self-hosted runner. This command runs nothing on the machine, connects to nothing and never sees the registration token.
  1. Save the script below on the machine, and read it. Only its first values (the label, the repository, the system) are the machine's: the rest is the same for every machine.
  2. Get a registration token for the repository (Settings, Actions, Runners, New self-hosted runner: it expires after one hour), and put it in SF_RUNNER_TOKEN in the shell of the machine
     (bash or zsh: read -rs SF_RUNNER_TOKEN, then export SF_RUNNER_TOKEN). It is never an argument of this command, and nothing here asks for it, reads it or prints it.
  3. Run it there as an ordinary user, never as root: sh <the file>. It downloads the pinned runner release, checks its checksum before it unpacks it, and registers the runner.
The kit uses no sudo and installs no service: it names the commands, and the ones that need administrator rights are yours.
What the machine needs for the jobs that the workflow puts on it (GitHub-hosted runners ship all of it), with the commands of Debian and Ubuntu:
  - Docker, usable by the user the runner runs as: sudo apt-get install -y docker.io, sudo usermod -aG docker <user of the runner>, then restart the runner service
  - psql, the PostgreSQL client (api and monorepo projects): sudo apt-get install -y postgresql-client
  - the browsers of Playwright (monorepo and web projects): without passwordless sudo, run sudo npx playwright install-deps once, then npx playwright install as the runner user. Not verified on a real machine.
  Membership of the docker group gives root on the machine. The jobs run as that user.
  The commitment job of the workflow checks Docker, and what else a command can, before the heavy jobs.
The caps and the priority of the commitment are applied to the service of the runner by a second script, after the kit, that you read and run with sudo on the machine. The three commands go in this order (the kit ends with them too):
  a. sudo ./svc.sh install   (installs the service and enables it; it does not start it)
  b. sudo sh <the limits script>   (writes a systemd drop-in for that service: /etc/systemd/system/<the service>.d/saasfoundry-limits.conf; no token, nothing from the network)
  c. sudo ./svc.sh start   (the service starts with the limits in place)
In one line, so that c never runs when b failed (typed one by one, a failure of b does not stop c): sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start
What b writes for build-box:
  CPUQuota=200%  (at most this much CPU time, 100% being one core)
  MemoryMax=2560M  (the processes of the service are killed by the kernel past this memory)
  MemorySwapMax=0  (no swap)
  OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)
  TasksMax=4096  (at most this many processes and threads)
  Nice=19  (lowest scheduling priority)
  CPUWeight=1  (the lowest share of the CPU when the machine is busy (the default is 100))
  IOSchedulingClass=idle  (disk access only when nothing else asks for it)
If b is never run, the service is not limited: it takes jobs without the caps whenever somebody starts it, and at the next boot of the machine, because step a enabled it. sf ci machine verify build-box reads what the service really has and says the difference.
The windows, the load and the disk are checked by the workflow that sf ci generate writes, before a heavy job starts. A container that a job starts runs outside the cgroup of the service, so the limits do not hold it (the workflow holds its PostgreSQL container to half of the caps).
Nothing is registered by this command: until the kit has run, a job placed on build-box waits for a runner that is not there.
Remove this runner BEFORE you make the repository public: a runner left registered on a public repository runs the code of the pull requests of any fork. The kit ends with the steps to remove it (./config.sh remove, with a removal token that GitHub gives).

-----8<----- the kit
(the script, about 140 lines, is printed here)
-----8<----- end of the kit

-----8<----- the limits script (a second file: read it, then run it with sudo between ./svc.sh install and ./svc.sh start)
(the limits script, about 110 lines, is printed here)
-----8<----- end of the limits script

Writes via: runner for this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.
```

Under `--as executor`, nothing is rendered, and the command says what you declare in the executor: the machine under the same label, with how to reach it kept in the executor's own configuration or in
your SSH configuration (an address, a user and a key never go in this repository); the commitment it reads from `sf ci resources list --json`; and the address of each protected site, which stays in
the clone.

## Verifying the limits of a runner

```bash
sf ci machine verify <label> [--ssh <alias>] [--yes] [--dry-run] [--json]
```

`verify` answers one question, read-only: are the limits of the commitment in effect on the service of the runner? It logs in to the machine over SSH with your consent, runs a closed list of commands
that only read (the same transport, the same consent and the same handling of what the machine answers as [`analyze`](#analyze-a-machine)), compares what the service has with the limits the commitment
gives ([Joining a machine](#joining-a-machine)), and says **in effect**, or the exact difference. It installs, writes, starts and stops nothing on the machine, and keeps nothing in the clone: not the
alias, not the result.

- **What it reads.** Whether the machine uses the unified cgroup hierarchy (`test -e /sys/fs/cgroup/cgroup.controllers`), the version of systemd, the runner services (`ls -d` on
  `/etc/systemd/system/actions.runner.*.service`), the drop-ins that this CLI writes, what systemd holds for those services (`systemctl show`, with the properties of the limits, `OOMPolicy` and
  `Result` only), for a service that runs, the files the kernel applies them through (`cpu.max`, `memory.max`, `memory.swap.max`, `pids.max` and `cpu.weight` of its cgroup) and the processes named
  `Runner.Listener` (`ps -ww -C Runner.Listener -o pid=,ni=,cgroup=`: a number, a niceness and a cgroup, never an argument and never another process). It shows every command before it runs any of
  them.
- **Which service.** The one whose name is the name the runner gives its service: `actions.runner.<owner>-<repository>.<label>.service`, built from the push remote of this clone (which must be a
  github.com repository: any other is refused with exit `2`, and so is a name the runner would cut, with exit `1`). GitHub does not tell an owner or a repository by the case of its name (`Acme/App`
  and `acme/app` are one repository), and the service keeps the case the runner was registered with: the exact spelling is looked for first and, when the machine has none, the one service that differs
  from it only by the case of its letters (the report names the service as the machine holds it). Several that differ only by case, and none exactly, are a difference: nothing says which is this
  repository's. The limits script follows the same rule for the name it reads in the file `.service` of the runner folder. A runner of the same label for **another** repository (the same label,
  another `<owner>-<repository>`) is a homonym: it is listed as information, never verified and never counted as the answer, in either direction.
- **What it compares.** The directives of the commitment, each in the unit (systemd) and, for the ones that are cgroup limits, in the kernel. **A value it did not read, or did not understand, is never
  in effect**: it is a difference. A service that is installed and never started is reported as not loaded, with what its drop-in file holds. `Nice` is read from the running `Runner.Listener` of the
  service, not from the unit: systemd applies `Nice` and the I/O class when the service starts, so a service that was started and then only reloaded still shows the new value in its unit and runs with
  the old one. A listener that carries another niceness, or that cannot be found, is a difference that asks for a restart. The I/O class has no reading that names no process (the kernel has no file
  for it): it is written by the same limits file at the same moment as `Nice`, so it is taken as in effect when the niceness is. The report says so, in its text and with `inferred` in the JSON, and
  says nothing of the niceness when the commitment asks for no low priority. `OOMPolicy` is read from systemd and must be `continue`. A systemd older than 243 has no `OOMPolicy`: a job past the memory
  cap stops the whole service whatever the limits file says, which is a difference of its own (`oom-version`), and the limits script cannot fix it (update systemd, or lend the machine through an
  executor). A service that failed with `Result=oom-kill` is reported as one that stopped because a job passed the memory cap, with the start to run again (and the limits first when the policy is not
  `continue`). A service that is installed and never started is not loaded: the start alone is what is left only when its limits file is the one of the commitment, and the limits script comes first,
  chained to the start, when that file is absent or stale.
- **What it does not read.** The containers a job starts run outside the cgroup of the service, and the limits do not hold them: they are not read, and the report says it. The windows, the load and
  the disk are checked by the workflow when a job starts, not by the machine. A `Runner.Listener` that is in the cgroup of no runner service is held by none of these limits, and `ps` sees it: it may
  have been started by hand (`./run.sh`), run in a container (the host sees the processes of its containers, in the cgroup of the container), or be the runner of another project. The report names the
  three, because the machine does not say which it is. It is a difference, and the limits script does not put it right: if it is the runner of this machine, stop it and run the runner as a service.
  `ps` sees only what the session sees: a runner under another process name, or one that the account of the session may not see (a machine can hide the processes of others), is not seen, and this is
  not a check that none runs. More than 64 `Runner.Listener` processes are not read, and that is a difference too, not a list cut short.
- **Your consent comes first, and it is given to the command.** Without `--yes` it prints the exact commands it would run, connects to nothing and exits `2`; at a terminal it asks instead. `--json`
  never asks. `--dry-run` prints the commands and connects to nothing, whatever else is passed, and needs no alias. The alias is the one you pass with `--ssh`, or the one `analyze` kept in the clone
  for that label, and it is never printed. A coding agent shows you the commands and passes `--yes` only on your answer; the guard hook refuses a real run to a delegated agent (`ci-machine-verify`),
  and `--dry-run` and `--help` stay allowed.
- **It says no before it connects** for what has nothing to verify: a Mac or a Windows machine, a machine an executor drives, a machine nobody recorded, and a push remote that is not a github.com
  repository (exit `2`, with `--dry-run` too, since the service cannot be named), and a commitment that holds no cap and no priority (exit `0`: the commitment asks for no limit on the service, so
  there is nothing to verify and nothing was contacted; a limits file written earlier, under a commitment that had a cap or a priority, may still limit the service, and the report says how to take it
  off: remove `/etc/systemd/system/<service>.d/saasfoundry-limits.conf`, then `sudo systemctl daemon-reload`, and restart the service).
- **Exit codes.** `0` when the limits are in effect, when there is nothing to verify, for a dry run and for a "no" at the prompt; `2` when they are not in effect (the difference is printed first),
  when no consent was given and when the machine cannot be verified by design; `1` when it cannot be done as given (an alias or an option that does not hold, a runner service whose name the runner
  would cut, a machine that could not be reached or read, a session that ended early).
- **The output as data.** `--json` prints `verifyVersion`, `label`, `unit` (the service it verified, as the machine holds its name), `status`, `systemd`, the `expected` directives, `inferred` (the
  directives that were inferred and not read: `["IOSchedulingClass"]` when the commitment asks for a low priority, an empty list otherwise), the `units` with their state, the `homonyms` (the services
  of the same label for another repository), the `differences` (each with its `id`, `unit`, `expected` and `found`) and the `steps`: the commands that put the limits in effect, in the order they run,
  and none when they are in effect or when what differs is not put right by the limits script (a runner outside every service, a machine without cgroup v2, a systemd before 243).

```bash
sf ci machine verify build-box --ssh builder --yes
```

When the limits are in effect:

```text
The limits of the commitment of build-box are in effect on its runner service (systemd 255).
  actions.runner.example-project.build-box.service: active (running). The service holds these (systemd, and the kernel for the ones that are cgroup limits):
  CPUQuota=200%  (at most this much CPU time, 100% being one core)
  MemoryMax=4096M  (the processes of the service are killed by the kernel past this memory)
  MemorySwapMax=0  (no swap)
  OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)
  TasksMax=4096  (at most this many processes and threads)
  Nice=19  (lowest scheduling priority)
  CPUWeight=1  (the lowest share of the CPU when the machine is busy (the default is 100))
  IOSchedulingClass=idle  (disk access only when nothing else asks for it)
The niceness is read from the running Runner.Listener of the service, because systemd applies Nice and the I/O class when the service starts and the unit alone cannot say what runs. The I/O class has no reading that names no process: it is inferred, and not read, from the niceness (the same limits file sets both at the same moment), so it holds when the niceness does. Restart the service after any change to the limits.
Not covered, and not read: a container that a job starts runs under the Docker daemon, outside the cgroup of this service, so these limits do not hold it. The windows, the load and the disk are checked by the workflow, when a job starts.
Nothing was changed on the machine, and nothing was kept in this clone.
```

When the service started before the limits script ran, `verify` exits `2` and says what differs and what puts it right (the `[error]` line goes to the error stream):

```text
The limits of the commitment of build-box are NOT in effect on its runner service. What differs:
  - cpu of actions.runner.example-project.build-box.service: the commitment says 200% (2 cores); found no limit (systemd)
  - memory of actions.runner.example-project.build-box.service: the commitment says 4096 MiB; found no limit (systemd)
  - swap of actions.runner.example-project.build-box.service: the commitment says no swap (0); found no limit (systemd)
  - oom of actions.runner.example-project.build-box.service: the commitment says continue (a job past the memory cap is killed alone, and the service stays up); found stop (systemd): a job past the memory cap would stop the whole service until somebody starts it again by hand
  - tasks of actions.runner.example-project.build-box.service: the commitment says 4096; found 4915 (systemd)
  - nice of actions.runner.example-project.build-box.service: the commitment says 19; found 0 (systemd)
  - weight of actions.runner.example-project.build-box.service: the commitment says 1; found no limit (systemd)
  - io of actions.runner.example-project.build-box.service: the commitment says idle; found not idle (systemd)
  - cpu-kernel of actions.runner.example-project.build-box.service: the commitment says 200% (2 cores); found no limit (kernel)
  - memory-kernel of actions.runner.example-project.build-box.service: the commitment says 4096 MiB; found no limit (kernel)
  - swap-kernel of actions.runner.example-project.build-box.service: the commitment says no swap (0); found no limit (kernel)
  - tasks-kernel of actions.runner.example-project.build-box.service: the commitment says 4096; found 4915 (kernel)
  - nice-kernel of actions.runner.example-project.build-box.service: the commitment says 19; found 0 (kernel: the running Runner.Listener of the service, which started before the limits were written): restart the service
  - weight-kernel of actions.runner.example-project.build-box.service: the commitment says 1; found 100 (kernel)

To put them in effect, on the machine, from the folder of the runner (sf ci machine join build-box --as runner --dry-run prints the limits script again), in this order:
  sudo ./svc.sh stop       (the script refuses to write under a service that runs, starts or stops: it already took jobs)
  sudo sh <the limits script> && sudo ./svc.sh start       (&& so that start never runs after a script that failed)
then run sf ci machine verify build-box again.
Nothing was changed on the machine, and nothing was kept in this clone.
```

Fix it with the steps it prints, in that order: `sudo ./svc.sh stop`, then `sudo sh <the limits script> && sudo ./svc.sh start`, then run `verify` again.
`sf ci machine join build-box --as runner --dry-run` prints the script again. When the service is stopped and holds no limit, the limits come **before** the start: `verify` says so and gives the
script first, never the start alone. When it is stopped and its limits are in place (after a job passed the memory cap, for one: `failed (failed)` with `Result=oom-kill`), the start alone is what it
prints.

## Removing a machine

```bash
sf ci machine remove <label> [--move <kind=resource>]... [--yes] [--dry-run] [--json]
```

`remove` takes a machine you lend out of `ci.resources.machines`, and moves with it everything in `.saasfoundry.json` that names it. It is the other half of [`commit`](#commit-what-you-lend), with the
same guarantees: it shows before it writes, and it writes nothing you did not validate.

- **It resolves the placement with the machine and without it, kind by kind.** The preview gives, for each kind of work, where it runs now and where it runs once the machine is gone, and why (the
  default placement, a resource you chose, a constraint). Only a kind that ran on the machine moves, and it moves where the rules of [the placement](#placement) say. A kind moves with the machine when
  `ci.placement` records it there too, even when it runs nowhere now (a Mac recorded as a self-hosted runner takes no work, and a check that needs secrets runs nowhere on a machine that is not
  trusted): the kind that names the machine is the kind that goes. Every other kind stays exactly where it is, and the command records it there when the rules alone would move it: removing a machine
  never moves work that was not on it. A kind can run on a machine without anything recorded for it, because a constraint moved it there (secrets need a trusted machine); the preview shows that one
  too. A policy that stays (it is not fixed on the machine) still places a kind that goes with the machine: where `sf ci policy set` would put it, a constraint's move included, and the default of its
  kind only when the policy gives it nothing.
- **A kind with nowhere to run is named first.** When the constraints leave a kind that ran on the machine no resource (the nightly suites that need secrets, when the machine is the only trusted one;
  a kind bound to a platform that no other resource has), the preview opens with it, before any question: the kind, why, the resources the constraints accept for it (the machines that are left,
  GitHub, this computer) and the command that names one. When none accepts it, the command says why and what to change in the manifest, and stops (exit `2`).
- **A kind that had nowhere to run before is said, and does not stop it.** A kind that had no resource before the removal and has none after it (a check that needs a Windows machine that nobody lent)
  is named too, under `Still nowhere to run`, with why and what to declare, and its row says `nowhere to run, as before`. That state was there before, so the removal does not refuse for it: a machine
  that nothing can replace must stay removable. Only a kind that the removal itself leaves with nowhere to run stops it. When a resource would take such a kind (this computer, for a check that needs
  secrets when no machine is trusted), the preview names the resources the constraints accept and the `--move` command, the same way as for a kind the removal leaves with nowhere to run; it says that
  nothing can take it only when no resource would.
- **`--move <kind>=<resource>` is how you place it.** The kind is `agentTests`, `prReady`, `nightly` or `release`; the resource is `github`, `local` or the label of a machine that stays. It is checked
  against the same constraints: a resource they refuse, or one that is not declared once the machine is gone, exits `2` with the reason and what is accepted; a kind that did not run on the machine
  exits `1`. Repeat it for several kinds. `--yes` never places a kind that has nowhere to run: the command exits `2`, with or without it, until you name where it goes.
- **Nothing is written without your validation.** `--yes`, or an answer at a terminal (the question defaults to no, and a no exits `0` with `Nothing written.`). With no terminal, or with `--json`, and
  without `--yes`, the command prints the removal and exits `2`. `--dry-run` shows the same and never writes. A word after the label, or after `--`, is refused (exit `1`).
- **One change.** The machine leaves the list, the resource of the policy (`ci.policy.resource`) and the kinds recorded on it (`ci.placement`) move, and an overflow that names it (`ci.overflow`) goes,
  since nothing can overflow to a machine that is not there: all in one write, under the lock of the manifest that every other command uses. The write is refused (exit `1`) when the `ci` block changed
  since the preview, and what was written is read back through the readers of the block. The other machines, GitHub, this computer and every other key stay as they were. The preview ends with the list
  of every key of `ci` that the write adds, changes or removes, computed from the block before and after, and nothing else of the file changes.
- **The project it leaves must still generate.** The block that is written is read again before it is, and it must carry no issue it did not carry, where the placement stands against the constraints
  included: that is what stops [`sf ci generate`](#what-generation-refuses-and-what-it-writes). A policy that stays and no longer gives the placement that is recorded (fixed on GitHub, and the nightly
  suites you moved to this computer because the only trusted machine is gone) is dropped, and the preview says so: every kind stays placed as `ci.placement` records it, and `sf ci policy set` chooses
  a resource again. And `sf ci generate` must plan the project as well as it planned it before: a refusal it did not make before is a refusal of the removal (exit `2`, naming the key it refuses, and
  `--move` to place the kind elsewhere). A refusal at the key of a kind that has a place now is told apart by its words: an old refusal at that key does not stand for a new one with another reason.
  **Work that did not run on the machine stays where the workflow runs it**: when dropping the policy (or recording a kind) would move such a kind in the generated workflow, from this computer to
  GitHub for one (a kind recorded as this computer reads as "nobody chose" once no policy stands behind it), the removal is refused (exit `2`, reason `generation`), naming the kind and what settles
  it: the `--move` that keeps the policy, or `sf ci policy set fixed <resource>` first. An overflow that stays and now applies to a kind that moved to this computer is said in one line.
- **What this clone kept of the machine goes with it.** Its SSH alias, the addresses of its protected sites and the summary of its last analysis live in the Git directory of the clone
  ([Analyze a machine](#analyze-a-machine)). They are removed after the manifest is written, and the preview and `--json` say which kinds of fact go, never their values. A machine that the manifest no
  longer names but that the clone still keeps facts of is cleaned the same way, after the same validation; if that cleanup fails after the manifest was written, the command says so (exit `1`) and a
  second run removes what is left.
- **It runs nothing on the machine or on GitHub.** It makes no SSH call and no request to GitHub, and it holds no token. A runner stays registered with the repository, and keeps taking the jobs that
  name its label, until you remove it, so the command prints the steps, built from the label and from the repository the clone pushes to: stop and uninstall the service, remove the one file of the
  limits script, `./config.sh remove` (it asks for a removal token, which you paste where it asks and never put on a command line), or **Force remove this runner** on GitHub for a machine that cannot
  be reached. For a machine that an executor drives, it says to remove it from the executor's own configuration too.
- **A workflow that still names the label is said.** When a workflow still sends a job to the label of the machine, that job waits for ever for a runner that is not there. The command reads every
  `.yml` and `.yaml` file of the workflow folders (`.github/workflows`, and those of each repository of a multirepo), not only the one `sf ci generate` writes, and looks for the label where a job
  chooses its runner (the `runs-on` values, a key of the matrix they read, and the `RUNS_ON_*` values of the generated workflow), without regard to case: the name of a job or of a step is no runner,
  and neither are comment lines. It reads at most a hundred files of a folder and a mebibyte of each, never follows a link, and says what it could not read (a link, a file that is not a regular one, a
  file over a mebibyte, a folder the system refuses) and which limit it passed, without ever printing what a file holds. It names the file. For the workflow that `sf ci generate` writes, it says to
  run [`sf ci generate`](#what-generation-refuses-and-what-it-writes) once the machine is removed: `sf ci generate` writes at once, and `sf ci generate --dry-run` is what shows what changes first. For
  any other workflow it says to edit it by hand: `sf ci generate` rewrites only the file it generates (`--json` tells which with `generated`).
- **A `ci` block that does not hold is never written to.** A block that reports an issue stops the command (exit `2`): fix it, then run it again. A machine that nobody recorded, with nothing kept for
  it in the clone, exits `2` too, and its label is not said back.

```bash
sf ci machine remove build-box --dry-run
```

The project of the example lends one machine, `build-box`, which is trusted, runs every kind of work (`sf ci policy set fixed build-box`), and whose nightly suites need secrets. Removing it leaves the
nightly suites nowhere to run, since GitHub is not trusted, so the command says it first, proposes the one resource the constraints accept (this computer), writes nothing and exits `2`:

```text
Once build-box is gone, this kind of work has nowhere to run:
  nightly full suites (it ran on build-box): secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted
    the constraints accept: local
Name where it goes, for example: sf ci machine remove build-box --move nightly=local (it shows the result again, and writes nothing until you validate it).

Machine build-box: remove
  linux x64, trusted, self-hosted runner, 2 cores at most, 4 GB memory at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority

Where each kind of work runs, before and after:
  agent tests while coding  build-box  -> local (default: as before the placement existed)
  pull-request-ready check  build-box  -> local (default: as before the placement existed)
  nightly full suites       build-box  -> none (nowhere to run)
  release builds            build-box  -> github (default: as before the placement existed)

Named in .saasfoundry.json besides its own entry, and what becomes of it:
  ci.policy.resource       fixed on build-box -> fixed, no resource chosen (each kind is recorded in ci.placement)
  ci.placement.agentTests  build-box -> local
  ci.placement.prReady     build-box -> local
  ci.placement.nightly     build-box -> not recorded (nowhere to run until --move names one of: local)
  ci.placement.release     build-box -> github

Would be removed from this clone too (in its Git directory, never in the manifest): its SSH alias, the address of 1 protected site, the summary of its last analysis. Their values are not shown.

.github/workflows/test.yml still names the label build-box: a job that asks for it waits for ever for a runner that is not there. Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).

This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.
build-box is registered as a self-hosted runner of the repository: it stays registered, and keeps taking the jobs that name the label build-box, until it is removed.
To remove a runner, on the machine, in the folder actions-runner-build-box of the home folder of the user who ran the kit:
  - if its service was installed: sudo ./svc.sh stop, then sudo ./svc.sh uninstall. If you ran the limits script, also remove its one file, /etc/systemd/system/actions.runner.example-project.build-box.service.d/saasfoundry-limits.conf (not the folder around it, which may hold other drop-ins), then run sudo systemctl daemon-reload;
  - then ./config.sh remove: it asks for a removal token, which you paste there and never put on a command line. GitHub gives it under Settings, Actions, Runners, the runner, Remove (it expires);
  - the same page has Force remove this runner for a machine that cannot be reached.
```

Name where it goes, and validate it:

```bash
sf ci machine remove build-box --move nightly=local --yes
```

```text
Machine build-box: remove
  linux x64, trusted, self-hosted runner, 2 cores at most, 4 GB memory at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority

Where each kind of work runs, before and after:
  agent tests while coding  build-box  -> local (default: as before the placement existed)
  pull-request-ready check  build-box  -> local (default: as before the placement existed)
  nightly full suites       build-box  -> local (your choice, --move nightly=local)
  release builds            build-box  -> github (default: as before the placement existed)

Named in .saasfoundry.json besides its own entry, and what becomes of it:
  ci.policy.resource       fixed on build-box -> fixed, no resource chosen (each kind is recorded in ci.placement)
  ci.placement.agentTests  build-box -> local
  ci.placement.prReady     build-box -> local
  ci.placement.nightly     build-box -> local
  ci.placement.release     build-box -> github

Will be removed from this clone too (in its Git directory, never in the manifest): its SSH alias, the address of 1 protected site, the summary of its last analysis. Their values are not shown.

.github/workflows/test.yml still names the label build-box: a job that asks for it waits for ever for a runner that is not there. Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).

This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.
build-box is registered as a self-hosted runner of the repository: it stays registered, and keeps taking the jobs that name the label build-box, until it is removed.
To remove a runner, on the machine, in the folder actions-runner-build-box of the home folder of the user who ran the kit:
  - if its service was installed: sudo ./svc.sh stop, then sudo ./svc.sh uninstall. If you ran the limits script, also remove its one file, /etc/systemd/system/actions.runner.example-project.build-box.service.d/saasfoundry-limits.conf (not the folder around it, which may hold other drop-ins), then run sudo systemctl daemon-reload;
  - then ./config.sh remove: it asks for a removal token, which you paste there and never put on a command line. GitHub gives it under Settings, Actions, Runners, the runner, Remove (it expires);
  - the same page has Force remove this runner for a machine that cannot be reached.

Writes in .saasfoundry.json, in one change; these are all the keys of ci it adds, changes or removes, and nothing else of the file changes:
  ci.resources.machines[build-box]  removed
  ci.policy.resource                removed (was build-box)
  ci.placement.agentTests           build-box -> local
  ci.placement.prReady              build-box -> local
  ci.placement.nightly              build-box -> local
  ci.placement.release              build-box -> github
Removed from .saasfoundry.json: the machine build-box and what named it. It reads back as shown.
Removed from this clone: what it kept of build-box.
.github/workflows/test.yml still names build-box: run sf ci generate (sf ci generate --dry-run shows what changes first).
sf ci placement shows where each kind of work runs now; what is left on the machine and on GitHub is yours (the steps are above).
```

`--json` prints the same as a versioned object (`removalVersion`): the machine, for each kind where it runs before and after, whether it is displaced, placed by `--move`, `unplaced` (the removal
leaves it nowhere) or `stillUnplaced` (it had nowhere before), and what the constraints accept and refuse for it, the places that name the machine, the policy that was dropped (`policyDropped`), the
overflow that now applies to a kind that moved (`overflow`), every key of `ci` that is written (`writes`), what changes in the order of fallback, the facts this clone keeps as categories and counts,
the workflows that still name the label, those that could not be read (`workflowsUnread`) and the limit that was passed (`workflowsIncomplete`), the steps that are left to you, and `written`. A
refusal says `refused` and one of the stable reasons `no-machine`, `unplaced`, `no-resource`, `move-refused`, `generation` or `unvalidated`.

## Usage report

`sf ci report` says, for one month and for each machine you lend, how much CI it ran and within which commitments, and, when an executor measured them, whether the machine kept them and whether a
protected site crossed its threshold. It only reads (the forge, the manifest and the clone) and writes nothing, in the project or on GitHub.

```bash
sf ci report [--month [YYYY-MM]] [--json]
```

`--month` takes a calendar month in UTC, as in `--month 2026-11`. Without a value, or without the flag, it is the current month **to date**, and a later run gives more. A value that is not `YYYY-MM`,
and a month that has not started, are refused (exit `1`).

```text
CI usage per machine, 2026-12 (2026-12-01 to 2026-12-31, UTC, month to date at 2026-12-22 14:03Z, a later run gives more)

Hours come from the forge's job timings: 3 runs and 2 jobs read from GitHub.

Machines
  mac-mini  14 h over 1 job
            commitment: macos arm64, trusted, self-hosted runner, 4 cores at most, only mon-fri 20:00-07:00
  builder   0 s over 0 jobs
            commitment: linux, not trusted

GitHub-hosted runners (no machine you lend): 3 h over 1 job

Jobs held back by the commitment of a machine: unavailable, no job that ran on a lent machine carries the commitment gate (the step "Check the commitment of the machine" of the job CI / Commitment gate): the generated workflow has it for a runner whose commitment holds a window, a load per core or a disk limit (sf ci generate).
Executor measurements (breaches, suspensions, protected-site incidents): unavailable, no executor has recorded anything in this clone (the journal is not there).

The hours are the forge's: a machine driven by an executor (via executor, the default) shows the jobs the forge saw, not the ones the executor ran itself over SSH.
```

**The hours come from the forge's job timings**: the seconds between the `started_at` and the `completed_at` of each finished job of each workflow run, which GitHub keeps. A job that runs across
midnight of the last day of the month counts for the part that fell in each month, so two reports never add up to more than the job ran. Every attempt of a run counts, because a re-run is time a
machine spent (`re-run` in the text, `reruns` in the JSON). A job that has not finished (queued, waiting or running) or has no usable timing is not counted, and the report says how many. A job goes to
a machine by the labels it asked its runner for, and never by the name of the runner, which is often the name of its host and is never read:

| The job's labels                                              | It is counted for                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `self-hosted` and the label of one declared machine           | That machine (`ci.resources.machines[].label`, compared without regard to case, as GitHub does)  |
| no `self-hosted`                                              | GitHub-hosted runners, on a line of their own: they are no machine you lend                      |
| `self-hosted` and the label of no declared machine, or of two | Self-hosted runners that no declared machine claims, on a line of their own, with no label named |
| none, or a job the workflow skipped (a job-level `if`)        | Nothing: it never reached a runner, so it ran nowhere                                            |

A machine driven by an executor (`via: executor`, the default) shows the jobs the forge saw: the ones the executor runs itself over SSH are not forge jobs, and the report says so.

**A read that is not whole says so, and never shows a zero.** Runs and jobs are read page by page, every page. GitHub returns at most 1000 results for a search of the runs, so a window that holds that
many is cut in two and read again, down to one hour. A run can be re-run for 30 days after it started, so the runs created that long before the month are listed too, and the jobs of one are read only
when it changed since the month began; the jobs of every attempt are read (`filter=all`). When a request fails, the rate limit is reached, GitHub answers in a form it does not document, or the read
would take more than 3000 requests, the report keeps what it read and says **PARTIAL**, with the reasons: its figures are a lower bound (`partial` and `forge.problems` in the JSON), and the exit code
is `0`. When not one request worked (`gh` not installed or not signed in, no access, a push remote that is not a GitHub repository), no hours are given: the machines show `unavailable`,
`forge.available` is `false` in the JSON, and the exit code is `1`.

**The jobs the commitment of a machine held back.** A runner that commits to a window, a load per core or a disk limit gets, in the workflow that `sf ci generate` writes, the job
`CI / Commitment gate`, and the heavy jobs (`CI / Impact validation` and `CI / Lifecycle validation`) begin with the same two steps
([The commitment of a lent machine](#the-commitment-of-a-lent-machine)). The report reads what the jobs API of the forge gives of them, by those names and by nothing else (`src/ci/usage-report.ts`):
the step `Check the commitment of the machine` completed (`success`), so the machine was asked, and then the step `Refuse the run` failed, so the machine said no. That is a **refusal**. The report
does not count a refusal as hours of CI (the seconds a job took to be refused are not the machine working for you) and does not count it as a test that failed (the report counts no failure of tests at
all): it lists it apart, with the machine, the run, where it happened (`gate` for the job `CI / Commitment gate`, `job` for a heavy job that read the window again) and the time it ended. A job that
the workflow did not ask the machine in (the check skipped), and a gate that failed instead of answering (a time zone the machine does not know), are no refusal: they are an hour of CI like any other.
While no job of a lent machine carries the gate, the refusals are **unavailable**, never none; once one does, a machine whose gate let every job through says `0`. A machine whose jobs carry no gate
says nothing of its refusals. The names are the ones of the workflow template, and a spec renders that workflow and holds the report to them, so that renaming a step breaks a spec and not a report
that counts nothing.

**What an executor adds.** An executor that enforces the commitments (FR-CIP-008) records what it measures in a journal in the Git directory of the clone, where nothing is committed
(`.git/saasfoundry/ci-executor-events.jsonl`): one JSON object per line.

```json
{ "v": 1, "at": "2026-12-03T02:14:00Z", "machine": "mac-mini", "type": "breach", "commitment": "maxCores", "job": "unit", "action": "suspended" }
```

| Key          | What it says                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`          | `1`. A line of another version is not read, and is counted                                                                                                                                                                                                            |
| `at`         | When it happened: an ISO 8601 instant **with its zone** (`2026-12-03T02:14:00Z`, `2026-12-03T04:14:00+02:00`). A date with no zone, a day that does not exist (`2026-02-30`) or any other spelling makes the line unreadable. An event dated in the future is flagged |
| `machine`    | The label of a machine of `ci.resources.machines` (any case; it is shown as the project spells it). An event of another machine is not counted, and is said to be left out                                                                                            |
| `type`       | `breach` (the machine crossed a commitment), `suspension` (a job was suspended or sent elsewhere) or `incident` (a protected site crossed its response-time threshold)                                                                                                |
| `commitment` | Optional. What a breach crossed, one of `maxCores`, `maxMemoryGb`, `maxDiskGb`, `window`, `windows`, `load` or `maxLoadPerCore`, counted by name in the report. Any other text is shown as `(withheld)`                                                               |
| `site`       | Optional. The label of the protected site of an incident, **as the machine lists it in `commitment.protect`**, counted by name: its URL stays on the executor's computer. Any other text is shown as `(withheld)`                                                     |
| `job`        | Optional. The job the event is about, **by the name the project declares** (see below). Any other name is shown as `a job this project does not declare`                                                                                                              |
| `action`     | Optional. What the executor did: `waited`, `suspended`, `resumed`, `rescheduled`, `cancelled` or `notified`. Any other word is not read, and the event is shown with no action                                                                                        |
| `to`         | Optional, for a `rescheduled` job. The resource it went to: `github`, or the label of a machine of the project (it is shown as the project spells it). Any other text is not read: it names a place and never locates one                                             |
| `kind`       | Optional. The kind of work of the job: `agentTests`, `prReady`, `nightly` or `release`. Any other word is not read                                                                                                                                                    |

The journal stays at **version 1**. `job`, `action`, `to` and `kind` are added to it, each optional, so that a line written before them is read as it always was, and a field that a reader does not
know is ignored. **One parser reads it** (`src/ci/executor-journal.ts`): `sf ci report` counts what it hands over (`readExecutorJournal` in `src/ci/usage-read.ts`), and `sf ci events` tells it.
**Every line is hostile data**, because whoever can write to the Git directory of the clone can write one: a line longer than 16384 characters is dropped as it is read and never kept, no more than one
line of text is in memory at a time (the lines already read are remembered by a 64-bit fingerprint each, in a table of a fixed size, **8 MiB** for the 500000 lines of the limit, whatever the journal
holds), a line of another version, a line that is not an event and an event of a machine the project does not declare are counted and not read (the journal's spelling of a machine is never printed),
and a link, a pipe, a folder or a file that cannot be read is an unavailable journal, said by its own reason (never read through a link, never waited for). A last line that has no end yet (an executor
is appending it) is not counted, and said so: it is not a line that was refused, it is one that is not there yet.

**Nothing a line says is printed as it says it.** A journal is shown on screens, and no filter of the forms an address can take is ever complete, so a text of it is shown only when it **is** a name
the project itself declares, or one of a closed set, and then in the spelling of the project:

- a `commitment` is one of the names above, a `site` is a label that the machine lists in `commitment.protect`, a `machine` is a machine of `ci.resources.machines`, and a place a job went to (`to`) is
  `github` or one of them;
- **a `job` is a name the project declares**, and an executor writes that name. The places that declare them are: the jobs of the workflow `sf ci generate` writes (`CI / Impact validation`,
  `CI / Commitment gate`...), the jobs of the workflows of the project (`.github/workflows/*.yml`, and those of each repository of a multirepo), by the name of the job, by its id when it has none, and
  as a pull request shows it (`<workflow> / <job>`), the CI jobs of `.molten/project.json` (`ci.jobs`: the name, the title, and the `local-<name>` status each publishes), and the statuses of
  `workflow.localCi.requiredStatuses`. The name is matched exactly (the case and the spaces are the project's own) once the blank around it is trimmed;
- what is none of these is shown as `(withheld)` for a `commitment` or a `site`, as `a job this project does not declare` for a `job`, and as not stated for a place or a kind that is not read. It is
  counted in a note ("2 event(s) carry a job that this project does not declare: it is shown as ..."), and **never printed**, in the text and in the JSON of `sf ci report` and `sf ci events`. No shape
  is tested: a name that looks like an address and is declared is the project's own, and a plain word that is not declared is withheld;
- when none of the places could be read, no job name is printed at all, and the note says why. When some could not be read (a link, a file over 1 MiB, JSON that does not parse), the note says which,
  so that a job shown as undeclared is known to be possibly theirs. Past a limit (a name over 200 characters, 5000 names, 100 workflow files in a folder) names are left out, and the note says that the
  list is not complete;
- a text that is shown is printed plain: a control character, an escape sequence or a bidirectional override of a name of the project becomes `?`, and a name is cut at 80 characters.

`sf ci report` counts breaches, suspensions and incidents by commitment and by site, and shows no job.

**A long journal is read from its end.** At most the last 500000 lines and the last 256 MiB are read: the file is read from the first whole line that the limit leaves (the line it cuts is dropped), so
that the most recent events are never the ones left out. The oldest events are then said not to have been read, with the date of the oldest event that was (`older` in the JSON, **PARTIAL** in the
text), and the figures are a lower bound. A line that repeats an earlier line exactly is counted once, and a note says how many were left out. An event dated more than five minutes after the clock of
the machine that reads is flagged: `sf ci events` warns, and `sf ci report` does not count it (it has not happened yet) and says how many.

The report counts the events of the month for each machine. With no journal, the executor measurements are **unavailable**, which is a degradation and not an error (the baseline needs no executor),
and never zero, since zero would say that someone watched. An empty journal is an executor that watched and saw nothing: zero. A line that cannot be read, an event of an undeclared machine, older
events that were not read and a last line that is not complete make the figures a lower bound and are said so. **SaaSFoundryAI does not write this journal**: it is the interface an executor has to
honor, and writing it is the executor's own work.

The JSON is versioned (`reportVersion`: 1) and is the report itself: `period`, `forge` (what was read, `available`, `partial` and `problems`), `machines` (for each: `commitment`, `via`, `jobs`,
`reruns`, `seconds`, `hours`, `skipped`, `executor`), `githubHosted`, `unclaimed`, `skipped` (`available`, and `jobs`, each with `machine`, `job`, `run`, `attempt`, `at`, `url` and `stage`),
`executor` (`available`, `reason`, `partial`, `problems`, `notes`, `older` and `totals`), `partial` and `warnings`. A figure that is not known is `null` there, and `unavailable` in the text.
`reportVersion` stays `1`: `skipped` keeps its name and gains `stage` and `attempt` (a re-run of a refused run is a new attempt, refused or not, and each is one line), and `executor` gains `notes` and
`older`, which no reader of version 1 reads.

## Executor events

`sf ci events` tells what an executor recorded about the machines you lend, one event at a time: which machine, which job, which commitment was crossed, what the executor did about it, and what is
left for you to do. It **only reads**: the journal of this clone (the one `sf ci report` counts, read by the same parser) and the manifest. It writes nothing, reaches no network, and tells no executor
anything, which is why an agent may run it without asking.

```bash
sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]
```

| Option      | What it does                                                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--machine` | Only the events of this machine, spelled as `ci.resources.machines` spells it (any case). A machine that the project does not declare is refused (exit `1`)                                           |
| `--since`   | Only the events from a day (UTC midnight, as `2026-12-01`) or from an instant with its zone (`2026-12-01T08:00:00Z`). A day that does not exist (`2026-02-30`) or anything else is refused (exit `1`) |
| `--limit`   | The most recent events to show, a whole number from 1 to 500 (default 20). The command says how many older ones it does not show                                                                      |
| `--json`    | The versioned object below, with the same facts                                                                                                                                                       |

```text
Executor events: 2 shown of 2, the most recent last

2026-12-03 02:14Z  mac-mini  breach of maxCores, job unit (agent tests while coding)
  done:   the executor rescheduled the job to github.
  The placement is unchanged: this is one job sent elsewhere, not a move of its kind. sf ci placement still says where each kind of work runs.
  to do:  Nothing to change in the manifest. To have the jobs wait for mac-mini instead, record it: sf ci machine commit mac-mini --when-busy wait.

2026-12-04 03:00Z  builder  protected site blog crossed its threshold
  done:   the journal does not say what the executor did.
  to do:  Look at the protected site blog and at what the CI ran on builder then (sf ci resources list shows what it protects).
```

**What it says when there is nothing to read.** A journal that is not there is `No executor has recorded anything here: ...`, which says that no executor wrote in this clone, and **nothing about what
happened on the machines you lend**: an executor that keeps no such journal leaves no trace in it. It is a degradation and not an error (exit `0`), and the command never says that nothing happened. A
journal that is there and cannot be read says that, with its cause (no permission, a symbolic link, a folder, a pipe), and never that no executor recorded anything:
`The journal is there and cannot be read: ...`. Outside a Git checkout there is no journal to read, and it says that. A journal with no line in it is an executor that watched and recorded none; **a
journal whose lines gave no event is not**: it says `No event could be read from the journal`, with the reasons. A line that cannot be read, an event of a machine the project does not declare, older
events that were not read (a long journal is read from its end, and the date of the oldest event read is given) and a last line that is not complete are counted and said under **PARTIAL**: the list is
then what was read, not all there is.

**A reschedule is not a move.** An event whose action is `rescheduled` says, under it, that the placement is unchanged. `sf ci placement` never reads the journal (a spec holds that: it imports nothing
that reads it), so a job an executor sent elsewhere never changes where a kind runs. The command also warns when the target is a resource the constraints do not accept for the kind (`kinds[].allowed`,
and this computer is never one), and when the executor rescheduled **against the declaration**: the machine says `wait` (it is the default), or it is registered as a self-hosted runner, which GitHub
queues and no executor drives. What it proposes then is a command that the CLI accepts for that machine, and never one it refuses: on a machine that waits it is
`sf ci machine commit <label> --when-busy next` (or to make the executor follow the declaration), on a machine that says `next` it is `--when-busy wait`, and on a runner, where `--when-busy` is
refused, it is to find what moved the job or to have an executor drive the machine (`sf ci machine join <label> --as executor`).

The JSON is versioned (`eventsVersion`: 1): `journal` (`available`, `reason`, `cause`, `partial`, `problems`, `notes`, `lines` and `older`), `filters` (`machine`, `since`, `limit`), `total` (the
events that match, `null` when the journal is unavailable) and `events` (for each: `at`, `machine`, `type`, `crossed`, `job`, `action`, `to`, `kind`, `done`, `todo`, `placementUnchanged`,
`outsideAllowed`, `againstDeclaration`, `declares` and `future`). A field that the journal did not give, or that this version could not read, is `null`; a `crossed` that the journal gave and that is
no commitment of the closed set is `(withheld)`, and a `job` that the project does not declare is `a job this project does not declare`. The journal's own spelling of a text is never in the output.

Exit codes: `0` for any reading, a journal that is not there included; `1` when the command cannot be used (not a Git checkout, no `.saasfoundry.json` or not JSON, a machine the project does not
declare, a `--since` or a `--limit` that does not hold).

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

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | The command's own exit code, passed through by `queue run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `75` | No slot came in time (`--wait`), or none was free under `--no-wait`: the holders are named, and a retry keeps the place                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `2`  | `policy set` said no on purpose: a resource that is not declared, a mode that is not `fixed`, a `ci` block that does not hold, a kind that no resource can take, or a placement that nobody validated (no `--yes`, and no terminal or `--json`); `generate` refused: the placement does not hold, so nothing was written; `machine analyze` refused: nobody consented to the commands (no `--yes`, and no terminal or `--json`), so nothing connected; `machine commit` refused: a machine that nobody validated, a `ci` block that does not hold, or a machine that looks like shared hosting without `--terms-allow-ci` (said first, before any preview), so nothing was written; `machine join` refused: a machine with no recorded commitment, a runner for a repository that is public or whose visibility could not be read, a Mac or a Windows machine as a runner (it joins through an executor only), or a push remote that is not on github.com, or a join that nobody validated, so nothing was written; `machine verify` said no: the limits are not in effect (the difference is printed first), nobody consented to the commands, a Mac or a Windows machine, a machine that an executor drives, a machine nobody recorded, or a push remote that is not on github.com; `machine remove` refused: a machine nobody recorded (and nothing kept for it in the clone), a `ci` block that does not hold, a kind of work that the removal itself would leave with nowhere to run (named first, whatever the flags), a project that `sf ci generate` would refuse once the machine is gone, a `--move` that the constraints refuse, or a removal that nobody validated (no `--yes`, and no terminal or `--json`), so nothing was written; `policy set-needs` said no: needs that nobody validated, or a `ci` block that does not hold |
| `1`  | The command cannot be used: not a Git checkout, no `.saasfoundry.json` or not JSON, an unwritable queue directory, a bad argument, no command after `--`, or a `ci` block changed since the preview; for `machine`: a label, an alias, an option or a value that does not hold, a word nobody asked for after the label, a cap above what the machine has, an analysis that was interrupted or of another platform, a store of the clone that is a link, readable by others, not valid, locked for too long or locked by something that is not a lock file (checked before anything connects), a machine that cannot be reached (the report says why), or a write that failed (for `analyze`, after the report was printed); for `machine join`: an `--as` that is missing or is not `runner` or `executor`, a registration token passed as an option (it is not read), or a value that the kit cannot hold; for `machine verify`: a label, an alias or an option that does not hold, no alias known for the machine, a runner service whose name the runner would cut, a machine that cannot be reached or that ends its session before it has answered everything (a machine that cannot be read is never "in effect"); for `machine remove`: a label, a `--move` or an option that does not hold, a `--move` for a kind that did not run on the machine, a `ci` block that changed since the preview, a store of the clone that does not hold (checked before anything is written), or a write that failed (the manifest first, then what the clone kept of the machine: the command says which was written); for `guide`: a step it does not have; for `policy set-needs`: a kind or a `--platform` that does not hold, nothing to record, or a `ci` block that changed since the preview                                                 |

`sf ci placement` and `sf ci resources list` exit `0` even when the block has issues: the default is read and the issues are shown. `sf ci events` exits `0` for any reading, a journal that is not
there or is only partly readable included, and `1` for a machine the project does not declare, a `--since` or a `--limit` that does not hold, and no checkout or manifest. `machine analyze`,
`machine commit`, `machine join`, `machine verify` and `machine remove` exit `0` for a report, a `--dry-run`, a machine that is already recorded as shown, and a "no" typed at the prompt;
`machine verify` also exits `0` when the limits are in effect, and when the commitment holds no cap and no priority (there is nothing to verify, and nothing is contacted). A `machine remove --dry-run`
exits `0` unless the removal itself leaves a kind of work with nowhere to run, or leaves a project that `sf ci generate` would refuse: it exits `2` then, since that is what it is there to say. A kind
that had nowhere to run before the removal and has none after it is named, and does not change the exit code.

## Examples

```bash
# The whole flow an agent follows, then one step of it
sf ci guide
sf ci guide lend
```

```bash
# Where does each kind of work run, and why
sf ci placement
```

```bash
# What recording that the release builds use secrets would change, and nothing written; then record it
sf ci policy set-needs release --secrets --dry-run
sf ci policy set-needs release --secrets --yes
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
# What the workflow would become for the placement, and nothing written
sf ci generate --dry-run
```

```bash
# Write the GitHub workflow the placement gives (a workflow you edited goes to a .saasfoundry.new sidecar)
sf ci generate
```

```bash
# The commands the analysis of a machine would run, and nothing connected
sf ci machine analyze mac-mini --ssh builder --dry-run
```

```bash
# Read the machine, once you have read those commands (the alias comes from your own SSH configuration)
sf ci machine analyze mac-mini --ssh builder --yes
```

```bash
# What recording the commitment of that machine would change, and nothing written
sf ci machine commit mac-mini --from-analysis --dry-run
```

```bash
# Record it, once you have read the change
sf ci machine commit mac-mini --from-analysis --yes
```

```bash
# What an executor declares for that Mac (a Mac joins through an executor only), and what recording it changes; nothing written
sf ci machine join mac-mini --as executor --dry-run
```

```bash
# The kit that registers a Linux machine as a self-hosted runner, with the script of its limits, and what recording it changes; nothing written, nothing run
sf ci machine join build-box --as runner --dry-run
```

```bash
# Record that it is a runner, once you have read both scripts (you then run them on the machine, as the output says, with the token in SF_RUNNER_TOKEN)
sf ci machine join build-box --as runner --yes
```

```bash
# The commands that would read the service of that runner, and nothing connected
sf ci machine verify build-box --ssh builder --dry-run
```

```bash
# Are the limits of the commitment in effect on its service? Read-only, over SSH, once you have read those commands
sf ci machine verify build-box --ssh builder --yes
```

```bash
# Where would each kind of work run without that machine, and does one have nowhere to run? Nothing written
sf ci machine remove build-box --dry-run
```

```bash
# Remove it, once you have read the change, and say where the nightly suites go
sf ci machine remove build-box --move nightly=local --yes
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

```bash
# The hours each machine you lend ran in November, from the forge, and what an executor measured
sf ci report --month 2026-11
```

```bash
# Have the jobs of that Mac go to the next resource its kind may run on when it is busy, instead of waiting for it (an executor reads it; a runner has none)
sf ci machine commit mac-mini --when-busy next --dry-run
```

```bash
# What an executor recorded about that Mac since the first of December, and what it did about it
sf ci events --machine mac-mini --since 2026-12-01
```
