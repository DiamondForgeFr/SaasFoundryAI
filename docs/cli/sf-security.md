# sf security

Declare the project's dependency security scan where tools read it.

The harness installs one scan in every project it manages (see [Dependency security](/guide/dependency-security)). `sf security` records which check is that scan and where its report is, in
`.saasfoundry.json` (`security.scan`) and, when the repository has one, in `.molten/project.json` (`ci.security`, the declaration MoltenTerm reads). A tool that reads either follows the scan without
asking you.

`sf new` and every `sf update` already do this. `sf security declare` is the command that resolves what they only reported.

A project has one dependency scan. When it already runs its own, `sf security scan` records whether it keeps it or uses the harness's (see
[A project that already has a scan](/guide/dependency-security#a-project-that-already-has-a-scan)).

When the scan fails a pull request, `sf security classify` says whether the pull request owns the advisories that block it or shares them with every other pull request. For a shared blocker,
`sf security ticket` files it once, in the ticket tool. Once the fix is ready, `sf security unblock` says which pull requests its merge unblocks, and checks it afterwards.

## Usage

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
sf security classify --pr <number> --check <name> [--json]
sf security ticket --pr <number> --check <name> [--dry-run] [--json]
sf security unblock list --ticket <ticket> --fix <number> [--json]
sf security unblock verify --ticket <ticket> --fix <number> [--dry-run] [--json]
```

Run it from the project root, the directory holding `.saasfoundry.json`.

## `sf security declare`

| Flag                | Description                                                                                                   | Default |
| ------------------- | ------------------------------------------------------------------------------------------------------------- | ------- |
| `--molten <choice>` | What to do when `.molten/project.json` declares another scan: `replace`, `adopt` or `leave`. Nothing is asked | -       |
| `--non-interactive` | Never ask: a difference is reported and nothing is written                                                    | -       |
| `--dry-run`         | Report what would be written, write nothing                                                                   | -       |
| `--json`            | Print one JSON document (implies `--non-interactive`)                                                         | -       |

What it does, repository by repository (the project root, or each repository of a multirepo):

| Situation                                                         | Result                                                                                                     |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| The harness's scan is not installed, and the manifest has no scan | Nothing is declared                                                                                        |
| The scan is installed, `.saasfoundry.json` has no `security.scan` | `security.scan` is recorded                                                                                |
| `.saasfoundry.json` already has a `security.scan`                 | It is never overwritten: it is the declaration `.molten/project.json` is brought to                        |
| There is no `.molten/project.json`                                | Nothing more: the CLI never creates it                                                                     |
| `.molten/project.json` has no `ci.security`                       | It is added. The rest of the file stays byte for byte, and the result is parsed again before it is written |
| `.molten/project.json` declares the same scan                     | Nothing is written. Case, spacing and order of the checks do not count as a difference                     |
| `.molten/project.json` declares another scan                      | Both are shown and you choose, see below                                                                   |
| The file cannot be read, or is a link                             | It is not touched, and the command exits 1                                                                 |
| The declaration is one MoltenTerm would reject                    | `.molten/project.json` is not written, and the problems are listed                                         |

### Another scan in `.molten/project.json`

| Choice    | Effect                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `replace` | `.molten/project.json` takes the project's declaration. Only `ci.security` is rewritten                                 |
| `adopt`   | `.saasfoundry.json` records the declaration of the file; the file is not touched. Refused if MoltenTerm would reject it |
| `leave`   | Both stay as they are. The manifest keeps the harness's declaration; it is asked again next time                        |

Without `--molten`, the command asks. With `--non-interactive`, `--json` or `--dry-run` it never asks: it writes nothing and prints both declarations. Which choice stands is yours: an agent does not
make it for you.

## `sf security status`

Prints the declared scan and where each `.molten/project.json` stands against it (`same`, `differs`, no `ci.security`, not there, unreadable). It reads the files and never runs `molten`. `--json`
prints the same as a document.

## `sf security scan`

One dependency scan per project: records the developer's answer, once, in `.saasfoundry.json` as `security.choice` (`{ "scan": "harness" | "project", "decidedAt": "<date>" }`).

| Command                    | What it does                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sf security scan keep`    | Records `project`. The harness installs no scan, and the scan the project runs is declared where tools read it. Offers to remove the harness's own scan if it is installed too |
| `sf security scan replace` | Records `harness`. Removes only the workflows you name or confirm, and installs the harness's scan once no other workflow runs one                                             |
| `sf security scan status`  | Shows the recorded choice, the scans found in each repository and whether the harness may install its own. Reads only; `--json` prints the same as a document                  |
| `sf security scan clear`   | Takes the choice back, so the next interactive `sf update` asks again. Installs and removes nothing                                                                            |

`keep` and `replace` take the flags below. Running one again with the same answer is harmless: it keeps the date of the first answer.

| Flag                | Description                                                                                                                            | Default |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--remove <path>`   | Remove this file. It must be one the command lists as removable; repeat for several. Nothing is removed that is not named or confirmed | -       |
| `--molten <choice>` | What to do when `.molten/project.json` declares another scan than the one this declares: `replace`, `adopt` or `leave`                 | -       |
| `--non-interactive` | Never ask: only the files named with `--remove` are removed                                                                            | -       |
| `--dry-run`         | Report what would be recorded and removed, change nothing                                                                              | -       |
| `--json`            | Print one JSON document (implies `--non-interactive`)                                                                                  | -       |

What is removable:

| Command   | Removable                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `replace` | A workflow of which **every** job runs a scanner. A scan job in a workflow that does other things is named, never edited     |
| `keep`    | The files of the harness's own scan that the CLI wrote and you did not edit. An edited file is left, and the command says so |

Without `--remove`, an interactive run asks for each removable file, with a default of no. A scripted run (`--non-interactive`, `--json`) removes only the files named with `--remove`, and a path that
is not removable is an error before anything is written.

### Who runs it

The choice is the developer's. The harness puts `sf security scan keep|replace|clear` and `sf security declare --molten replace|adopt|leave` in the permissions that ask, and its guard hook refuses
them to an agent that was handed a task: a delegated agent never records the choice. `sf security status` and `sf security scan status` only read, and are allowed. When `sf update` or `sf status`
reports a scan with no recorded choice, the agent asks the developer once, then runs the command the developer picks.

## `sf security classify`

When a new advisory is published overnight, the scan turns red on every open pull request, and none of them brought it. Fixing it inside one of them is the wrong place: the same fix would be made
again in each. `sf security classify` is the question an agent asks first, for a failing check of a pull request. Is it the declared scan? If so, which of the advisories that block it come from this
pull request's diff, and which do not?

| Flag             | Description                                                                                                                                                | Default  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `--pr <number>`  | The pull request whose check failed                                                                                                                        | required |
| `--check <name>` | The failing check, as the pull request shows it: `<workflow> / <job>` (with or without the event after it, as in `(pull_request)`), or the name of the job | required |
| `--json`         | Print the versioned answer as one JSON document                                                                                                            | -        |

It reads the declaration in `.saasfoundry.json` (`security.scan`), then GitHub, on the repository the `origin` remote names: the pull request, the checks of its head commit, the run of the failing one
and its job (for the attempt), the report in the artifact of that run, and the files of the pull request's diff. When the diff changes `.saasfoundry.json` or an npm lockfile it also reads that file at
the merge base of the pull request, and the lockfile at its head. It writes nothing, on GitHub or on disk, and it never reads the log of a run: the advisories come from `report.json`.

### The verdicts

| Verdict          | `classified` | What the agent does                                                                                                                      |
| ---------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `not-scan`       | `false`      | The check is not the declared scan (or the project declares none). It is an ordinary red check: the usual rule of In Review applies      |
| `not-classified` | `false`      | It is the declared scan, but nothing safe can be said (the `reason` says why). It says so, and treats the check as an ordinary red check |
| `own`            | `true`       | Every blocking advisory comes from this pull request's diff. It fixes them in the pull request, as for any red check                     |
| `shared`         | `true`       | No blocking advisory comes from the diff. It is a shared blocker: the agent does not fix it inside this pull request                     |
| `split`          | `true`       | Both. The pull request fixes the advisories in `own`; the ones in `shared` are a shared blocker                                          |

### Whose an advisory is

An advisory is the pull request's **own** when something the diff changes could bring its package or module. That is the file rule, and it is always applied first:

| Ecosystem | The diff changes                                                                                                                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm       | The `package-lock.json`, `npm-shrinkwrap.json` or `package.json` of the advisory's directory (`location`), or the `package.json` of a workspace that lockfile covers. A `.npmrc`, another manager's lockfile or workspace file in that directory or above it     |
| Go        | Any file under the directory of the advisory's module (the whole repository for a module at the root), or, anywhere in the repository, a file Go compiles or builds with (`.go`, `.c`, `.h`, `go.mod`, `go.sum`, `go.work`, `vendor/modules.txt`…, listed below) |
| Any       | A file that `security.scan.dependencyfiles` names, as a path, a glob or a directory                                                                                                                                                                              |

A renamed file counts under both its names. It is **shared** only when the diff changes none of these. The test is on files and not on the package: a pull request that adds a dependency whose own
dependency is the vulnerable one changes a manifest and never names the vulnerable package, and that advisory is still its own. A monorepo with several lockfiles is read lockfile by lockfile: a change
to `web/package-lock.json` makes the advisories of `web` the pull request's own and leaves those of `api` shared.

Go has no lighter rule. The policy blocks a Go finding when the code calls the vulnerable function, so a pull request that only adds `api/handler.go`, calling a function of a module that was already
required, turns a finding that did not block into one that does, with no dependency file in its diff. Any file under the module counts, whatever it is.

A module also builds code that is not under it: a `replace` directive in its `go.mod` (`replace example.com/lib => ../lib`), or a `use` in a `go.work`, points it at any directory of the repository,
and the command does not read them to follow the path. So a Go advisory is own whenever the diff changes, **anywhere in the repository**, a file that Go compiles or that drives its build: `.go`, `.s`,
`.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.m` or `.syso` (the C, C++, Objective-C and assembly files cgo builds), `go.mod`, `go.sum`, `go.work`, `go.work.sum` or `vendor/modules.txt`. The
extensions are compared without regard to case, and a renamed file counts under both its names. That is too broad in a repository that holds several independent Go modules, where a change in one makes
the advisories of the others own, and it is the safe side: the pull request fixes them, as for any red check.

`security.scan.dependencyfiles` must name the policy and every file the scan runs from (for example `security/dependencies.json` and `scripts/saasfoundry/dependency-*.cjs`). The command cannot know a
file the declaration does not list, and a pull request that edits one can change what the scan blocks.

#### The npm lockfile that the diff changes

Under the file rule alone, a pull request that touches the lockfile of a directory would own every advisory of that directory, also one published overnight in a package it did not change. For npm the
command goes one step further, so that such an advisory is not fixed in the wrong pull request. When the diff changes the lockfile of the advisory's directory (and, besides it, only `package.json`
files of that directory or of its workspaces), it reads that lockfile at the **merge base** of the pull request and at its head, from GitHub, and compares the package:

- It is **shared** (`lockfile-entry-unchanged`) only when the lockfile of the merge base holds the package exactly as it is now: the same version, at the same places of the tree, with the same
  `resolved`, `integrity` and `dev`, `optional`, `devOptional` and `peer` flags, reached by the same production dependencies from the root and from each workspace, and the same list of workspaces. The
  same version found elsewhere in the tree while the diff adds a new path to it, or changes its `resolved` or `integrity`, is not that.
- It is **own** (`lockfile-entry-changed`) when any of these differs.
- It is **own** too, and never shared, whenever the comparison cannot be made (`lockfile-not-compared`): the report gives no version, the lockfile is missing at the merge base or at the head, it is
  `lockfileVersion` 1, not valid, larger than 8 MiB or over 100000 entries, GitHub cannot be read, or more than ten lockfiles are to be compared.

The formats compared are `package-lock.json` and `npm-shrinkwrap.json`, `lockfileVersion` 2 or 3. Every other case keeps the file rule alone and says `dependency-file-changed`: a manifest changed with
no lockfile in the diff, another manager's lockfile, a Go module, a renamed file among the ones that bring the advisory, a `.npmrc`, and any file that `security.scan.dependencyfiles` names, the policy
and the scripts of the scan included.

Each advisory says which rule decided in its `reason`, so that a reader can tell a file that was only seen to change from a lockfile that was compared:

| `reason` of an advisory      | Whose  | The rule                                                                                                    |
| ---------------------------- | ------ | ----------------------------------------------------------------------------------------------------------- |
| `dependency-file-changed`    | own    | A file the diff changes could bring it, and no comparison applies                                           |
| `lockfile-entry-changed`     | own    | The lockfile was compared with the one of the merge base, and the package is not there as it is now         |
| `lockfile-not-compared`      | own    | The lockfile is in the diff and could not be compared: the safe answer                                      |
| `lockfile-entry-unchanged`   | shared | The lockfile is in the diff, and the package is in the one of the merge base as it is now: `files` is empty |
| `no-dependency-file-changed` | shared | The diff changes none of the files that could bring it                                                      |

The price of the safe side is paid by the pull request, never the other way round: whatever the command cannot establish is an own advisory, fixed in the pull request as every red check is today.

### When it does not classify

The report, the artifact, the diff and every field in them are written by whoever opened the pull request, or by a program they changed. The command reads each with a bound and a strict shape,
executes nothing, and takes no path from them. Anything missing, cut, too large, inconsistent or of a shape it does not know is `not-classified`, never `shared`:

| `reason`                    | Why                                                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declaration-invalid`       | `security.scan` is not usable                                                                                                                         |
| `no-report-declared`        | The declared scan names no `report`                                                                                                                   |
| `report-format-unsupported` | The declared report is not in the `moltenterm` format                                                                                                 |
| `unsupported-forge`         | The `origin` remote is not a GitHub repository                                                                                                        |
| `gh-missing`                | The GitHub CLI is not installed                                                                                                                       |
| `no-access`                 | `gh` is not signed in, or has no access to the repository (GitHub answers 404 to a repository it hides)                                               |
| `rate-limited`              | GitHub's rate limit was reached                                                                                                                       |
| `no-network`                | GitHub did not answer                                                                                                                                 |
| `forge-error`               | GitHub answered something the command cannot use                                                                                                      |
| `pull-request-closed`       | The pull request is closed or merged                                                                                                                  |
| `fork-pull-request`         | The pull request comes from a fork: it wrote the workflow that wrote the report                                                                       |
| `check-not-found`           | The head commit has no check of that name                                                                                                             |
| `check-not-failing`         | The check passed (or was cancelled or skipped)                                                                                                        |
| `check-pending`             | The check has not finished                                                                                                                            |
| `ambiguous-check`           | Several failing checks of the pull request have that name                                                                                             |
| `not-an-actions-job`        | The check is not a GitHub Actions job of this repository, so it has no run and no attempt                                                             |
| `run-not-for-head`          | The run, the artifact or the diff is not for the commit the pull request is at                                                                        |
| `no-report`                 | The run left no artifact that `report.artifact` names                                                                                                 |
| `report-not-for-attempt`    | The run has such artifacts, but none of the attempt that produced the failing check                                                                   |
| `report-expired`            | The artifact has expired                                                                                                                              |
| `report-too-large`          | The artifact (over 64 MiB), the report (over 8 MiB) or the list of blocking advisories (over 500) is larger than it reads                             |
| `report-unreadable`         | The archive is damaged, or does not hold the file `report.file` names                                                                                 |
| `report-invalid`            | The report is cut, not of schema 1, whose counts do not match its list, whose advisory names a directory no lockfile covers…                          |
| `scanner-input-failure`     | The report says the scan could not give a verdict: it names no advisory to classify                                                                   |
| `no-blocking-advisory`      | The report holds no blocking advisory, so the check is red for another reason                                                                         |
| `diff-truncated`            | GitHub lists fewer files than the pull request changes (it lists 3000 at most): a dependency file could be missing                                    |
| `scan-changed`              | The pull request changes what the scan runs from (its workflow, anything under `.github/`, the root `.npmrc`): a report it can rewrite proves nothing |
| `declaration-changed`       | The pull request changes `security.scan` in `.saasfoundry.json`: the declaration it reads is then the pull request's own                              |
| `declaration-unverified`    | The diff touches `.saasfoundry.json`, and the declaration of the merge base cannot be read or compared                                                |

`not-scan` has two reasons: `no-scan-declared` (no `security.scan` in the manifest) and `check-not-declared` (the check is not one of `security.scan.checks`).

The report is the one of the attempt that produced the failing check. A run that was re-run leaves one artifact per attempt (`dependency-security-<run number>-<attempt>`): the command asks GitHub
which attempt the failing job belongs to and reads the newest artifact of that attempt only. When it names no attempt, an artifact is taken only for a run that was never re-run.

The declaration is read from the checkout, which is the pull request's own version when the pull request edits `.saasfoundry.json`. When the diff touches that file, the command reads it at the merge
base of the pull request and compares `security.scan` with the one it uses: when they differ it is `declaration-changed`, when the declaration of the merge base cannot be had it is
`declaration-unverified`. Either way the check is an ordinary red check.

### The answer

`--json` prints this document. It is versioned: inside `securityClassifyVersion` 1 a key is never renamed or given another meaning, and a verdict or a reason is never removed. The keys are always
there, in this order. The human output is the same facts on a few lines.

| Key                       | Value                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `securityClassifyVersion` | `1`                                                                                                                                 |
| `pullRequest`             | The pull request asked about                                                                                                        |
| `check`                   | The check as it was asked, cleaned and cut to 200 characters                                                                        |
| `verdict`                 | One of the verdicts above                                                                                                           |
| `classified`              | `true` for `own`, `shared` and `split`                                                                                              |
| `scan`                    | Whether the check is the declared scan: `true`, `false`, or `null` when the declaration could not be read                           |
| `reason`                  | Why the check is not the scan, or was not classified; `null` for a classified verdict                                               |
| `message`                 | What to do, in one sentence the command wrote: no word of the report is in it                                                       |
| `head`                    | `{ sha, base }`: the commit the verdict is about, and the branch the pull request goes into; `null` before the pull request is read |
| `report`                  | `{ status, generatedAt, run, artifact }` of the report that was read; `null` when none was                                          |
| `own`                     | The blocking advisories the pull request brings (a list of the objects below)                                                       |
| `shared`                  | The blocking advisories it does not bring                                                                                           |
| `counts`                  | `{ blocking, own, shared }`                                                                                                         |

Each advisory has `id`, `ecosystem` (`npm` or `go`), `package`, `version`, `fixedVersion` (`null` when the report gives none), `severity`, `surface`, `location` (the directory of the lockfile or of
the Go module, `.` for the root), `reason` (the rule that decided, one of the five of "Whose an advisory is") and `files`: the files of the diff that bring an own advisory, five at most, empty for a
shared one.

```json
{
  "securityClassifyVersion": 1,
  "pullRequest": 12,
  "check": "Dependency security / Dependency security",
  "verdict": "split",
  "classified": true,
  "scan": true,
  "reason": null,
  "message": "Some blocking advisories come from this pull request's diff and the others do not: fix the own advisories in this pull request; the shared ones are a shared blocker, not fixed here.",
  "head": { "sha": "3f9c2a7d41b8e6a05c1d9f2e7b4a8c6d0e1f2a3b", "base": "develop" },
  "report": { "status": "blocked-policy", "generatedAt": "2026-12-23T05:17:00Z", "run": 555, "artifact": "dependency-security-214-1" },
  "own": [
    {
      "id": "GHSA-aaaa-1111-bbbb",
      "ecosystem": "npm",
      "package": "axios",
      "version": "1.6.0",
      "fixedVersion": "1.6.8",
      "severity": "high",
      "surface": "shipped-runtime",
      "location": "web",
      "reason": "lockfile-entry-changed",
      "files": ["web/package-lock.json"]
    }
  ],
  "shared": [
    {
      "id": "GHSA-cccc-2222-dddd",
      "ecosystem": "npm",
      "package": "semver",
      "version": "7.5.1",
      "fixedVersion": "7.5.2",
      "severity": "high",
      "surface": "shipped-runtime",
      "location": "api",
      "reason": "no-dependency-file-changed",
      "files": []
    }
  ],
  "counts": { "blocking": 2, "own": 1, "shared": 1 }
}
```

Every word that came from the report, the diff or the check reaches the output with each character a terminal acts on replaced by `?`. The output holds no address, account or repository name, and no
line of a log.

### Exit codes

| Code | Meaning                                                                                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | An answer was given, whatever the verdict: a shared blocker, an own defect, a check that is not the scan, and a scan that was not classified, a missing access or no network included |
| `1`  | The command cannot be used: no `.saasfoundry.json` (or not JSON), a `--pr` that is not the number of a pull request, a `--check` that is empty or longer than 500 characters          |

The verdict is in the answer, not in the exit code: an agent that reads a non-zero code of a command it ran reads it as the command breaking.

With `--json`, a command that cannot be used prints one line on the output, `{ "securityClassifyVersion": 1, "error": "<what is wrong>" }`, and exits 1: the same version key as an answer, then the
sentence the command wrote, cleaned like every other text of the output. A reader of the stream tells it from an answer by the `error` key, which an answer never has. Without `--json` it prints
`Error: <what is wrong>` on the error output.

## `sf security ticket`

A shared blocker is fixed once, and not in each pull request. `sf security ticket` is the command an agent runs once `sf security classify` says a failing check is a shared blocker: it files the
blocker in the ticket tool, in one ticket, whichever pull request noticed it first. The open ticket that already lists the advisories gets what it lacks, and a ticket is created only when none does.

| Flag             | Description                                                                            | Default  |
| ---------------- | -------------------------------------------------------------------------------------- | -------- |
| `--pr <number>`  | The pull request whose check failed                                                    | required |
| `--check <name>` | The failing check, as the pull request shows it, exactly as for `sf security classify` | required |
| `--dry-run`      | Say what would be created or changed, and write nothing                                | -        |
| `--json`         | Print the versioned answer as one JSON document                                        | -        |

It writes tickets, so the harness does not allow it without asking, as it does for the commands that only read. `sf security classify` is one of them: it reads the report of a run and the diff of the
pull request, writes no ticket, no file and no comment, and the harness allows it like `sf security status`.

### What it does

1. It runs `sf security classify` itself, in the same process, for the pull request and the check. A verdict is never handed to it. Only `shared`, and the `shared` advisories of a `split`, go further:
   for any other verdict the answer is `not-shared`, and the ticket tool is not asked anything.
2. It asks the adapter of the project's ticket tool what it implements (`capabilities --json`, which is local). A tool that does not declare every command the flow needs creates nothing: the answer is
   `unsupported`, it names the commands that are missing and lists the advisories, so that they can be filed by hand.
3. It looks, through the adapter, for the **open** tickets whose body holds the marker line of one of the advisories. The adapter reads the open issues itself, newest first, and not the search index:
   the index lags a creation by seconds, and two runs would each see nothing. It reads them by cursor, which an issue that closes while the pages are read does not shift (a page number would move, and
   a ticket could fall between two pages while the list says it reached its end), and the pull requests of the repository, which a page of the REST list counts, are no issue and are not read. The list
   is read to its end or the command stops (`search-incomplete`): the ticket it looks for could be in the rest.
4. When an **open** ticket lists any of the advisories, that ticket is the one. If several do, the earliest is, and the others are **left open, as they are**, and named in a warning and under
   `others`: this command closes no ticket but the one it created itself in the same run (step 6). The ticket is read again right before every write, and what it lacks is merged into **that** body,
   not into the copy the search returned minutes before: what a person typed meanwhile stays. What it lacks is added: the advisories (a row of the table and a marker line each) and the pull request,
   in the list of blocked pull requests. A ticket that lacks nothing is not written at all. Before it writes, the command checks again that the ticket is still open, still believed and still lists an
   advisory; when it is not, it searches once more, and a ticket that is gone again is a failure (`write-failed`). A ticket whose author is a member or a collaborator whose permission could not be
   read is read and linked, but never written to: the search is said to have failed (`search-failed`) before any write. After the write the ticket is read back, and once more after two seconds, and
   written again over a concurrent edit that took its place; a warning says when a text of a person is no longer in it. The write replaces the whole body, and no ticket tool writes on the condition
   that the body is still the one that was read: a text saved by someone else in the few seconds between the read and the write is replaced, and the command cannot prevent it. It finds it out
   afterwards where the forge keeps the history of the edits of a body. That history holds, for each save, the time of the save and the **whole body** it wrote, and it records the first save of a
   ticket twice, the second entry holding the body it replaced with the time the ticket was created. The save of the command is the one that wrote the body the command wrote; any other save made after
   the last change the command read, whatever the account (a developer and their agent usually share one), whose text is no longer in the ticket gives **one** warning: the number of the ticket and the
   time of the save, and where to look, the edit history of the ticket. The warning prints no account and no text of the save: the history is written by anyone who can edit the ticket. When the forge
   gives no history, nothing is said, and nothing is claimed: that window stays open. A second race stays open too: a save that read the old body and lands after the second reading of the ticket, more
   than two seconds after the write, replaces what this run added, and nothing looks again, so that a pull request this run listed can be missing from the ticket; it is listed again when the command
   runs again for that pull request.
5. When none does, it reads the **closed** tickets that listed an advisory, best effort: a closed ticket is never reopened, and the new ticket links it, under "Earlier tickets". A list of the closed
   tickets that cannot be read, or not to its end (a repository holds more closed issues and pull requests than the command reads), stops nothing: the new ticket links none of them, and a warning says
   so. The command refuses (`ambiguous-block`) when an open ticket of a maintainer holds the marker line of an advisory and no generated block it can read (an end marker a person removed, a code fence
   left open that swallows the block): that ticket cannot be written to, and it is not nothing, so no ticket is created beside it; the answer names it, and a ticket of someone who cannot write never
   causes this. It refuses (`untrusted-account`) when it cannot tell which account it runs as (a token of an app has none, or reading it failed), because the next run could not find what it creates:
   nothing is created until it can. It reads the milestone being prepared: one that cannot be read is not a project that has none, and the command refuses (`milestone-unreadable`) instead of creating
   a ticket that lands in none. Then it creates **one bug**: through `workflow-cli.sh create-ticket`, so the rules of ticket creation apply as to any ticket, with `--complexity bug` (the default rule
   of the project exempts a bug from an SRS page, so no escape hatch is used, and none that is set in the environment reaches the scripts), in that milestone (the active milestone of the working line;
   the ticket has none when the project has none, and the answer says so). A project whose ticket gate does not exempt a bug is refused (`ticket-gate`): the answer names `sf srs ticket-gate status`,
   the gate is the developer's, and running the command again changes nothing. Any other end of the creation that did not give the number of the ticket is not "nothing was created": the command looks
   for the ticket of its own account, and, when it finds it, writes into it what this run adds, or does not claim it; when the search does not return it, the answer says that the ticket may exist.
6. A run that created a ticket looks again, until the search returns the ticket it created (every 2 seconds, for 30 seconds at most). A concurrent run may have created another: of the open tickets
   that list the advisories, the earliest stays (by creation time, then by number). When it is not this run's ticket, the run closes its **own** ticket as a duplicate of the earlier one, with a
   comment, and only then: when it saw its creation answer with the number, when the ticket holds **exactly the body the run wrote** (a line typed anywhere in it, inside the generated block too, or an
   advisory another run added, means it stays), and when what the run listed in it is in the earlier ticket, which is written and read back. It reads its ticket again once, right before the close, and
   a ticket that changed meanwhile stays open. A `gh` that has no `--duplicate-of` closes it with the comment, in the same call, as not planned, and a warning says so. When the close fails, or one of
   these does not hold, both tickets stay open: the answer names the one left open and says why, and a later run does not finish the job. When this run's ticket was closed meanwhile, the warning says
   only that, and the answer is the earlier ticket. When the ticket is not returned within 30 seconds, the answer says so and the ticket stays: nothing is guessed.
7. Last, for the ticket it created or reused, it reads the column of the board (`status --json` of the adapter) and says in `fixUnderWay` whether the ticket is In progress or later, before the last
   column, in the order of `workflow.statuses`: then somebody is already delivering the fix, and only the pull request was to be added. An open ticket in the last column while the check is still red
   is delivered by nobody, so it is `false`. A column the workflow does not name, or a board that cannot be read in full (GitHub answered errors and no status of the board), leaves it `null` with a
   warning for the second, and the ticket is read before anybody starts a fix.

### Who fixes it

The workflow skill of a project says it in `reference/shared-blocker.md`, which its status documents point to when a check is red:

- **With delegation `allowed`**, the session asks the developer nothing. It runs the command once more just before it starts, moves the ticket to In progress, routes the fix
  (`sf agents route --task bug-fix --ticket <n> --record`) and starts that agent in a worktree of its own. A ticket that `fixUnderWay` says is under way is not delegated again.
- **The base of the fix** is the one of the blocked pull request, delegated or not, or, for a release pull request (its base is the release branch, which no fix targets), its head branch. The worktree
  is cut from it, and the fix's pull request targets it (`create-pr <ticket> --draft --base <base>`). When it is not the working branch, the ticket of the fix is put on that line first
  (`workflow-cli.sh milestone assign` for a release or milestone line, the stream's label for a stream line): the ticket is filed in the milestone being prepared, and the Done guard refuses a merge
  into another line. When `base-branch <ticket>` still prints another branch (a release branch with no version, a ticket tool with no milestones), the session stops and asks.
- **A delegated agent** that meets the block neither fixes it in its own pull request nor delegates it. On a `split` it fixes its own advisories only. Its hand-back names the ticket, and adds
  `blocker=<ticket>` to its [`SF-DELEGATION` line](./sf-agents.md#a-shared-blocker-is-not-a-failure) when the block alone keeps it from its check.
- **With delegation `declined`**, or on a host that cannot delegate, the session tells the developer that it builds the fix itself and when, and says so in the ticket.

So that a delegate's claim is checked rather than believed, the command writes into the Git common directory of the clone (`saasfoundry/shared-blockers.jsonl`). A run that created or reused a ticket
writes one line: the ticket, the pull request, the verdict (`shared` or `split`), the tickets the pull request delivers (the one its branch names, and those a closing keyword names; `Part of` closes
nothing) and when the run started reading. A run that finds something else than `shared` for a pull request writes a line that says it of the pull request alone, with no ticket: `split`, `own`, no
advisory blocking the check any more (a run of the check succeeded, or its report blocks on none), or a pull request that changes what is checked (the scan or its declaration), which leaves nothing to
verify the excuse with. A run that settles nothing writes nothing: another check, a rate limit, no network, a check still running, cancelled or skipped, a report that cannot be read. For each pull
request the latest line counts, by the time its run started reading, so a slow run that ends after a newer one does not undo it. A dry run writes nothing, a tool that filed nothing adds no ticket, and
a line that cannot be written is a warning of the answer, never a failure of the command.

### The ticket

The body holds one generated block, between two HTML comment markers. A person writes around it: what is before and after the markers is never touched, and what is between them is rewritten.

| Part                  | What it holds                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A table               | One row per advisory and location: the advisory, the package or module, its version, the fixed version, the surface and the location |
| One marker line each  | `<!-- sf-security-advisory: <id> -->`, alone on its line: what the search matches, and only a whole line, to the letter              |
| Blocked pull requests | The pull requests whose check this blocker made fail, each once                                                                      |
| Earlier tickets       | The closed tickets that listed one of the advisories, each marked closed                                                             |

An advisory is matched by its id, exactly: `GHSA-1` is not `GHSA-12`. A ticket holds 200 advisories at most; with more, or with a body that would be larger than GitHub accepts, the answer is `refused`
and nothing is written.

The block is the one a person leaves. An end marker closes the nearest begin marker before it, never one across another, so a begin marker whose end a person removed is plain text, and the text under
it is never rewritten; a marker inside a fenced code block is a quotation, and opens, closes and lists nothing. A body that holds more than one block is refused (`ambiguous-block`): which one is the
ticket's cannot be told, so nothing is written, and a body that holds the marker line of an advisory and no block at all that can be read is refused the same way. When a block is written after a body
that ends inside a code fence, the fence is closed first.

### Whose tickets count

A marker line is plain text that anyone can type into an issue of a public repository, so two things must hold. First, the marker counts only **inside one generated block**: a marker line pasted in a
ticket about something else (a documentation example, a quotation) does not make it the ticket of a blocker, and that ticket is never rewritten. Second, its author must be able to write to the
repository: `OWNER`, `MEMBER` or `COLLABORATOR`. An association is not proof of write access, since a member of an organization or a collaborator may be allowed to read and nothing else. So when the
adapter could read the permission of the author, the permission decides (`admin`, `maintain` and `write` count, `triage`, `read` and `none` do not, and it can never make a stranger a maintainer); when
it could not, an `OWNER` stands, and a `MEMBER` or a `COLLABORATOR` is **read and linked, never written to**: a ticket of such an author that this run would write to makes the search fail
(`search-failed`) before any write, since an association alone is no proof that its author may write.

The adapter drops the tickets of anyone else before any limit applies: they are counted and listed by number and author, never carried, so that a few hundred issues written by strangers cannot hide
the ticket that is looked for, nor stop the command. They are listed under `ignored` and used for nothing: they are not reused, they do not stop a ticket from being created, they are not linked, and
they are never the earlier ticket that closes this run's. The one exception is a ticket of the account the command runs as, which is kept whole: when the repository does not believe that account (an
automation account that GitHub does not report as a collaborator), the ticket it created would never be found again, and each pull request would create one more. The command warns after a creation
that the next run will not find the ticket, and refuses before creating another (`untrusted-account`). It refuses the same way when it cannot tell which account it runs as: that is not "no account",
and nothing is created until it can.

What a report says is untrusted too. An advisory id must be the id of an advisory (letters, digits, `.`, `_`, `:` and `-`, 64 characters at most, with no `--`), or the whole run is refused
(`invalid-advisory`) and nothing is created. It is the only text of the report that reaches a title or a marker. A package, a version, a surface and a location are cleaned like every text of the
output, have `<`, `>`, `|`, a backslash and a backtick replaced, and are written inside a code span: no mention, reference, link or comment of a report acts in the ticket.

### The outcomes

| `outcome`      | Exit | What happened                                                                                                              |
| -------------- | ---- | -------------------------------------------------------------------------------------------------------------------------- |
| `created`      | `0`  | No open ticket of a maintainer listed the advisories: one bug was created, and `ticket` is its number                      |
| `reused`       | `0`  | An open ticket already listed one of them: `ticket` is that ticket, and `added` is what this run put in it                 |
| `would-create` | `0`  | `--dry-run`: what `created` would do                                                                                       |
| `would-reuse`  | `0`  | `--dry-run`: what `reused` would do                                                                                        |
| `not-shared`   | `0`  | The check is not a shared blocker (`own`, `not-scan`, `not-classified`): there is nothing to file, and `reason` says why   |
| `unsupported`  | `2`  | The ticket tool cannot do it: nothing was created, `missing` says which commands, `advisories` lists what to file by hand  |
| `refused`      | `2`  | A rule of the command says no: nothing was created, and the message says when a ticket was written before the rule applied |
| `failed`       | `1`  | A call to the ticket tool failed: the message says which ticket was created or written before it                           |

| `reason`                | Outcome       | Why                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-ticket-tool`        | `unsupported` | The project has no ticket tool (`workflow.tool`), or `none`                                                                                                                                                                                                                                              |
| `adapter-not-installed` | `unsupported` | The adapter of the ticket tool, or the workflow script that applies the rules of ticket creation, is not installed: run `sf update`                                                                                                                                                                      |
| `no-contract`           | `unsupported` | The adapter declares no contract: it has no `capabilities` command                                                                                                                                                                                                                                       |
| `adapter-unreadable`    | `unsupported` | The adapter declares a contract this command cannot read                                                                                                                                                                                                                                                 |
| `missing-capability`    | `unsupported` | The adapter does not declare `find-or-create`, or a ticket command the flow sends                                                                                                                                                                                                                        |
| `search-incomplete`     | `refused`     | The ticket looked for could be missing from the answer of the ticket tool. On GitHub: it lists more open issues than the command reads (forty pages of a hundred). On Jira: most often, an earlier creation got no answer and the search may not name that ticket yet; wait some minutes, then run again |
| `invalid-advisory`      | `refused`     | An advisory of the report has an id that is not an advisory id                                                                                                                                                                                                                                           |
| `too-many-advisories`   | `refused`     | More advisories than one ticket holds (200), or a body that would be too large for the ticket tool                                                                                                                                                                                                       |
| `ticket-full`           | `refused`     | The ticket to reuse cannot hold what this run would add                                                                                                                                                                                                                                                  |
| `ambiguous-block`       | `refused`     | A ticket holds the marker of an advisory and no one generated block the command can read (two, or damaged): no ticket is created beside it                                                                                                                                                               |
| `ticket-locked`         | `refused`     | Jira only: the description of the ticket holds what cannot be written again, and the message names it (see [on Jira](#on-jira)). Nothing is written, and no other ticket is created                                                                                                                      |
| `untrusted-account`     | `refused`     | The account of the command cannot be told, or a ticket it created for these advisories exists and the repository does not believe its author                                                                                                                                                             |
| `ticket-gate`           | `refused`     | The rules of ticket creation refused the bug (the SRS ticket gate): the developer decides, and running it again changes nothing                                                                                                                                                                          |
| `milestone-unreadable`  | `refused`     | The milestone being prepared could not be read: it is not a project that has none, so no ticket is created                                                                                                                                                                                               |
| `search-failed`         | `failed`      | The ticket tool could not be searched, a ticket could not be read, or the permission of the author of a ticket to write to is unknown                                                                                                                                                                    |
| `create-failed`         | `failed`      | The ticket could not be created, or its creation did not answer and the search does not return it: it may exist (the message says)                                                                                                                                                                       |
| `write-failed`          | `failed`      | A ticket could not be updated or closed, did not hold what was written after three tries, or was closed while this run wrote to it                                                                                                                                                                       |

For `not-shared`, `reason` is the one of `sf security classify`, or `own`.

### The ticket tool

The search and the marker go through the adapter of the ticket tool, as an optional capability that `capabilities --json` declares: `find-or-create`, with two commands, `find-tickets` (the tickets
whose body holds a text, in the state asked for: `--state open`, read by cursor, `closed` or `all`, read by page of the list, or one ticket read fresh) and `close-duplicate`. The command also needs
the commands of the `ticket` capability: `create-ticket`, `edit-ticket` and `comment`.

`find-tickets` answers the account it runs as, the tickets of the authors the repository believes (with the author, association and permission of each) and, for the others, only a count and a short
list of numbers and authors. It reads the permission of an author once, never for an owner, and for twenty authors at most. Nothing of an issue is ever passed to a command as an argument, so a body of
any size, or hundreds of issues, cannot stop it. Read for one ticket with `--with-edits`, it also answers the history of the saves of its body that the forge keeps (the time and the whole body of each
save, and no account), or `null` when the forge gives none. `close-duplicate` closes a ticket as a duplicate of another, and refuses a ticket as its own duplicate; a `gh` older than `--duplicate-of`
gets one close as not planned, with the comment in the same call, and says which way it closed.

| Ticket tool       | What it does                                                                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `github-projects` | Declares `find-or-create`: the command files the blocker                                                                                 |
| Jira              | Declares `find-or-create`: the command files the blocker. See [on Jira](#on-jira)                                                        |
| Linear, Notion    | Their adapters declare no contract today: the answer is `unsupported` (`no-contract`), nothing is created, and the advisories are listed |

#### On Jira

The tickets are in Jira and the pull requests stay on GitHub: a ticket is a key (`PROJ-41`), and a number is always a pull request. `Resolves #41` in a pull request names no ticket there;
`Resolves PROJ-41` does. The decisions are the ones above, with these differences:

- **Whose tickets count.** Jira gives no right to write for each author. The ticket of any Atlassian account counts, and the one of a customer of a service desk does not.
- **The search can be late.** Jira's search names a new ticket after some seconds, sometimes later. The tickets this clone created in the last hour are always found. After a creation, the command
  waits until the search names its own ticket, asks once more 5 seconds later, and keeps the earlier ticket when another run created one. This makes a double unlikely, not impossible: the search can
  name your ticket before the one a colleague's run created just before, and nothing tells the command then. When the search does not name its own ticket within 30 seconds, a warning says that it
  could not check. Two tickets can then stay open: the next run uses the earlier one and names the other in `others`.
- **What a person writes around the block is kept.** The command reads the ticket again just before it writes, and starts over when somebody changed it. Two texts can still be lost: one typed
  **between the two markers**, which the next write removes without a warning, and one saved in the instant between that last read and the write.
- **Some content locks a description.** The command does not rewrite a description that holds an image or a file, a smart link (Jira's editor makes one of an address you paste), a table, a date, a
  status, a mention, a panel, an emoji of the site, a task or decision list, an expand, columns or a macro (`ticket-locked`, and the message names what it found): add what the message says by hand, or
  move that content to a comment and run the command again.
- **A duplicate** gets a comment and moves to Done, through the statuses in between when the workflow has no direct transition. The reason is in the record of that move, and the Jira resolution is not
  written. The command closes only a ticket that nobody started, while the other one is open. It reads both again just before each move; somebody who starts the ticket, or closes the other one, in the
  instant between that read and the move is not seen. When it stops there, it says what it sent and what to undo. `jira-cli.sh close-duplicate`, run again in the same clone, finishes a closing that
  was cut, unless the ticket changed since: it then says what to do by hand.
- **No milestone** is set: `milestone` is `null`, and a warning says so.

### The answer

`--json` prints this document. It is versioned: inside `securityTicketVersion` 1 a key is never renamed or given another meaning, and an outcome or a reason is never removed. The keys are always
there, in this order. The human output is the same facts on a few lines.

| Key                     | Value                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `securityTicketVersion` | `1`                                                                                                                                                                      |
| `pullRequest`           | The pull request asked about                                                                                                                                             |
| `check`                 | The check as it was asked, cleaned and cut to 200 characters                                                                                                             |
| `dryRun`                | `true` for `--dry-run`                                                                                                                                                   |
| `outcome`               | One of the outcomes above                                                                                                                                                |
| `reason`                | Why, for `not-shared`, `unsupported`, `refused` and `failed`; `null` for the others                                                                                      |
| `message`               | What to do, in one sentence the command wrote: no word of the report is in it                                                                                            |
| `verdict`               | The verdict of `sf security classify`                                                                                                                                    |
| `ticket`                | The number of the ticket to read and to fix (its key, as text, where tickets are keys: `"PROJ-41"`), or `null` when there is none: no address, no account, no repository |
| `ticketStatus`          | The column of the board `ticket` is in; `null` when it is in none, when it could not be read, and when no ticket was worked on                                           |
| `fixUnderWay`           | `true` from In progress to the column before the last, `false` earlier, in the last one or in none, `null` when unknown                                                  |
| `milestone`             | The milestone a created ticket was put in; `null` when it was not created, or when the project has none being prepared                                                   |
| `added`                 | `{ advisories, pullRequest }`: the ids this run added to the ticket, and whether it added the pull request to its list                                                   |
| `linked`                | The closed tickets the created ticket links, newest first, none reopened                                                                                                 |
| `duplicate`             | `{ closed, of }` when this run closed the ticket it created as the duplicate of an earlier one, else `null`                                                              |
| `others`                | The other open tickets of a maintainer that list one of the advisories: left open and not touched, this run's own that it kept                                           |
| `ignored`               | `{ ticket, reason }` of the tickets that carry a marker and whose author cannot write to the repository (`author-not-maintainer`)                                        |
| `advisories`            | The shared advisories: `id`, `package`, `version`, `fixedVersion`, `surface` and `location` of each                                                                      |
| `missing`               | The commands the ticket tool lacks, for `unsupported`                                                                                                                    |
| `warnings`              | What is not as it should be and the outcome does not say: a ticket the search did not return, a text replaced by a write                                                 |

```json
{
  "securityTicketVersion": 1,
  "pullRequest": 12,
  "check": "Dependency security / Dependency security",
  "dryRun": false,
  "outcome": "created",
  "reason": null,
  "message": "Created #41 for 1 advisory; pull request #12 is listed in it.",
  "verdict": "shared",
  "ticket": 41,
  "ticketStatus": "Backlog",
  "fixUnderWay": false,
  "milestone": "v1.6.0",
  "added": { "advisories": ["GHSA-cccc-2222-dddd"], "pullRequest": true },
  "linked": [37],
  "duplicate": null,
  "others": [],
  "ignored": [],
  "advisories": [
    {
      "id": "GHSA-cccc-2222-dddd",
      "package": "semver",
      "version": "7.5.1",
      "fixedVersion": "7.5.2",
      "surface": "shipped-runtime",
      "location": "api"
    }
  ],
  "missing": [],
  "warnings": []
}
```

Every word that came from the report, the diff or the check reaches the output with each character a terminal acts on replaced by `?`. The output holds no address, account or repository name.

### Exit codes

| Code | Meaning                                                                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | An answer was given: a ticket was created or reused (or would be, with `--dry-run`), or the check is not a shared blocker                                                                            |
| `1`  | The command cannot be used (no `.saasfoundry.json`, a `--pr` that is not the number of a pull request, a `--check` that is empty or longer than 500 characters), or a call to the ticket tool failed |
| `2`  | The ticket tool cannot do it, or a rule says no: `unsupported` and `refused`. Nothing was created; the message says when a ticket was written before the rule applied                                |

With `--json`, a command that cannot be used prints one line, `{ "securityTicketVersion": 1, "error": "<what is wrong>" }`, and exits 1; a reader tells it from an answer by the `error` key. Without
`--json` it prints `Error: <what is wrong>` on the error output.

## `sf security unblock`

Once the pull request that fixes a shared blocker is ready, the session tells the developer what merging it unblocks, and after the merge it finds out whether that happened. `list` is the reading
before the merge, `verify` the one after. Neither of them merges, pushes, re-runs, closes or reopens anything: the merge is the developer's.

| Flag                | Description                                                                                        | Default  |
| ------------------- | -------------------------------------------------------------------------------------------------- | -------- |
| `--ticket <ticket>` | The ticket of the shared blocker, as `sf security ticket` wrote it: its number, or its key on Jira | required |
| `--fix <number>`    | The pull request that fixes it                                                                     | required |
| `--dry-run`         | `verify` only: say what would be recorded, and write nothing                                       | -        |
| `--json`            | Print the versioned answer as one JSON document                                                    | -        |

Both read the ticket and the pull requests it lists. The ticket is used only when its author can write to the repository, and `--fix` only when its branch or a closing keyword names the ticket and it
does not come from a fork. `verify` writes the ticket. Neither command is among those the harness allows without asking.

### Before the merge

`list` answers `ready` only when the fix is open, out of draft and mergeable, each declared scan check has a run that passes on its head, and the check `ready-pr` applies is green on that head
(`local-ci-gate`, which changes nothing). The fix is read again at the end: it must still be open, out of draft and mergeable, at the same head and into the same base. Otherwise the answer is
`not-ready`, with why.

When it is ready, `message` is what the session tells the developer: `merge #20, it unblocks #12, #14.`, the pull requests being those the ticket lists. A failing check is the blocker of the ticket
only when the ticket lists what blocks it: the advisory, for the same package, version and location. A pull request whose latest report cannot be read stays in the message, with a note that another
blocker of its own is not ruled out. The message is a forecast: only `verify` shows that a pull request is unblocked.

| State            | In the message | Meaning                                                                                                             |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------------- |
| `will-unblock`   | yes            | Every declared scan check has a verdict, and what fails is what the ticket lists                                    |
| `other-base`     | no             | It goes into another branch than the fix: that branch needs the fix too                                             |
| `conflicting`    | no             | It conflicts with its base: GitHub runs no `pull_request` workflow on it                                            |
| `own-advisories` | no             | It is also blocked by something the ticket does not list: an advisory, or the same one in another package or folder |
| `no-verdict`     | no             | A declared scan check has no run on its head, or one still running, cancelled or skipped: `needs` says which        |
| `already-green`  | no             | Its latest scan passes already                                                                                      |
| `closed`         | no             | Closed without a merge since                                                                                        |
| `merged`         | no             | Merged since                                                                                                        |
| `unknown`        | no             | It could not be read (a rate limit, no network): run the command again                                              |

A release pull request, whose head branch is the base of the fix, is reached by the merge and is not `other-base`.

### After the merge

A green run proves nothing by itself. GitHub runs a `pull_request` workflow on the merge commit of the pull request into its base, both as they were at the event, and re-running a run uses the same
commit: a re-run never brings the fix. So a run counts only when it is proven to hold the fix, in one of two ways:

- the head of the pull request holds the merge of the fix: then every run on that head does, a `workflow_dispatch` run on the branch included (how a project runs its checks while a pull request is a
  draft);
- the log of a `pull_request` run names the merge commit it checked out (`+<sha>:refs/remotes/pull/<n>/merge`), that commit is the merge of the current head into a base that holds the fix, and the
  branch the pull request goes into holds that base: retargeted since, nothing scanned it on the new one, even one that holds the fix too.

Anything else counts for nothing, a green run included. A pull request with no such run is `needs-new-run`: its branch takes the base in (`gh pr update-branch <n>`), which starts a new run. `verify`
does not do it: a branch the session does not deliver is someone else's, so the developer is asked first, and a fork is updated by its author. A pull request that conflicts with its base cannot be
updated that way, and `needs` says so.

Every declared scan check has to show it: one with no run on the head leaves the pull request not `green`. The runs of a check are read newest first. One still running is the answer (`pending`), a
cancelled or skipped one is passed over, and the first one proven to hold the fix is the answer. A newer failing run is never passed over for an older green one: not proven to hold the fix, no older
green counts, and with a log that cannot be read it is `red`. A newer passing run whose log cannot be read hides no older one proven green. A failing run older than a passing one is not the latest
word: with a log that cannot be read it is never `red`, and the check is `unknown` or `needs-new-run`.

| State           | Unblocked | Meaning                                                                                  |
| --------------- | --------- | ---------------------------------------------------------------------------------------- |
| `green`         | yes       | Every scan check has a run that holds the fix and passes                                 |
| `blocked`       | no        | A run that holds the fix fails on an advisory, which is named                            |
| `red`           | no        | A run fails and no advisory can be named for it: none in its report, or nothing readable |
| `pending`       | no        | A run is still running                                                                   |
| `no-verdict`    | no        | Its head holds the fix, and the run was cancelled or skipped                             |
| `needs-new-run` | no        | A scan check has no run that is proven to hold the fix                                   |
| `conflicting`   | no        | It conflicts with its base: GitHub makes no merge commit, so there is no run             |
| `other-base`    | no        | Its base does not hold the fix                                                           |
| `closed`        | no        | Closed without a merge since                                                             |
| `merged`        | no        | Merged since                                                                             |
| `unknown`       | no        | A read failed, or the log that would prove a passing run is gone: never counted          |

With several scan checks, a pull request is `green` when all of them are. Two limits: `verify` reads what the scan said and does not look at whether the pull request changed the scan itself, which its
review is for; and GitHub keeps the logs and the report of a run for a limited time, after which a new run is needed.

### The record in the ticket

`verify` writes a second generated block in the ticket, one row for each pull request the ticket lists, with the head it was read at. The text around it is never touched. A second run of the same
facts changes nothing (no time is written). A row is replaced by what a later run reads, with two exceptions: a pull request that cannot be read takes no row back, and a `green` row stays over a
failed read, a merge or a close of the very head it was proven at. Any other state, and any other head, replaces it. The record is written whether the ticket is still open or was closed by the merge,
with the readings and retries of `sf security ticket`, and only when the author of the ticket is known to be able to write.

```markdown
<!-- sf-security-unblock:begin -->

## After the fix

Fix: #20, merged into `develop`. Written by `sf security unblock verify`: write your own text outside the two markers, what is between them is rewritten.

| Pull request | State         | Head           | Scan run | Still blocking |
| ------------ | ------------- | -------------- | -------- | -------------- |
| #12          | green         | `222222222222` | 1201     | -              |
| #14          | needs-new-run | `444444444444` | -        | -              |

<!-- sf-security-unblock:end -->
```

### The outcomes

| `outcome`     | Exit | Step     | What happened                                               |
| ------------- | ---- | -------- | ----------------------------------------------------------- |
| `ready`       | `0`  | `list`   | The fix is green: `message` is what to tell the developer   |
| `not-ready`   | `0`  | `list`   | Do not ask for the merge yet: `reason` says why             |
| `merged`      | `0`  | `list`   | The fix is merged already: run `verify`                     |
| `evaluated`   | `0`  | `verify` | Each pull request was read, and the ticket holds the record |
| `not-merged`  | `0`  | `verify` | The fix is not merged yet                                   |
| `refused`     | `2`  | both     | A rule says no, and nothing was written                     |
| `unsupported` | `2`  | both     | The forge or the ticket tool cannot do it                   |
| `failed`      | `1`  | both     | A call failed                                               |

| `reason`                | Outcome       | Why                                                                                                                                                                                 |
| ----------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fix-closed`            | `not-ready`   | The fix is closed without a merge                                                                                                                                                   |
| `fix-draft`             | `not-ready`   | The fix is still a draft: `ready-pr` comes first                                                                                                                                    |
| `fix-conflicting`       | `not-ready`   | The fix conflicts with its base                                                                                                                                                     |
| `mergeability-unknown`  | `not-ready`   | GitHub has not computed yet whether it can be merged: run the command again                                                                                                         |
| `scan-not-run`          | `not-ready`   | A declared scan check has no verdict on its head                                                                                                                                    |
| `scan-pending`          | `not-ready`   | The scan is still running on its head                                                                                                                                               |
| `scan-red`              | `not-ready`   | The scan fails on its head                                                                                                                                                          |
| `gate-red`              | `not-ready`   | The check `ready-pr` applies is not green: `workflow-cli.sh local-ci-gate` says why                                                                                                 |
| `gate-unavailable`      | `not-ready`   | That check cannot run here (a delegated worktree, no workflow script)                                                                                                               |
| `head-moved`            | `not-ready`   | The fix was pushed while it was read                                                                                                                                                |
| `base-changed`          | `not-ready`   | The fix was retargeted to another base while it was read                                                                                                                            |
| `no-scan-declared`      | `refused`     | The project declares no dependency scan                                                                                                                                             |
| `declaration-invalid`   | `refused`     | The declaration of the scan is not usable                                                                                                                                           |
| `no-report-declared`    | `refused`     | It names no report, so nothing can say what blocks a pull request                                                                                                                   |
| `not-a-blocker-ticket`  | `refused`     | The ticket holds no block of a shared blocker                                                                                                                                       |
| `ticket-not-believed`   | `refused`     | Its author cannot write to the repository                                                                                                                                           |
| `ambiguous-block`       | `refused`     | It holds two generated blocks of the same kind                                                                                                                                      |
| `ticket-locked`         | `refused`     | Jira only: the description of the ticket holds what cannot be written again, and the message names it (see [on Jira](#on-jira)). Nothing is written, and no other ticket is created |
| `not-the-fix`           | `refused`     | Neither the branch of `--fix` nor a closing keyword of it names the ticket                                                                                                          |
| `fix-from-fork`         | `refused`     | `--fix` comes from a fork                                                                                                                                                           |
| `record-too-large`      | `refused`     | The record does not fit in the body of the ticket                                                                                                                                   |
| `unsupported-forge`     | `unsupported` | The `origin` remote names no GitHub repository                                                                                                                                      |
| `no-ticket-tool`        | `unsupported` | The project has no ticket tool                                                                                                                                                      |
| `adapter-not-installed` | `unsupported` | The adapter of the ticket tool is not installed: run `sf update`                                                                                                                    |
| `no-contract`           | `unsupported` | The adapter declares no contract (Linear and Notion today)                                                                                                                          |
| `adapter-unreadable`    | `unsupported` | The adapter declares a contract this command cannot read                                                                                                                            |
| `missing-capability`    | `unsupported` | The adapter lacks a command the flow sends, the same ones as `sf security ticket`                                                                                                   |
| `gh-missing`            | `failed`      | The GitHub CLI (`gh`) is not installed                                                                                                                                              |
| `no-access`             | `failed`      | GitHub refused a read, or the pull request is not there                                                                                                                             |
| `rate-limited`          | `failed`      | GitHub rate limit reached                                                                                                                                                           |
| `no-network`            | `failed`      | GitHub could not be reached                                                                                                                                                         |
| `forge-error`           | `failed`      | GitHub answered something that could not be read                                                                                                                                    |
| `ticket-read-failed`    | `failed`      | The ticket could not be read                                                                                                                                                        |
| `ticket-write-failed`   | `failed`      | The record could not be written; the answer still holds what was read                                                                                                               |

A pull request that cannot be read does not stop the step: it is `unknown`, with the same reason.

### The answer

`--json` prints this document. Inside `securityUnblockVersion` 1 a key is never renamed or given another meaning, and an outcome, a reason or a state is never removed. The keys are always there, in
this order.

| Key                      | Value                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `securityUnblockVersion` | `1`                                                                                     |
| `step`                   | `list` or `verify`                                                                      |
| `ticket`                 | The ticket of the shared blocker: a number, or a key as text on Jira                    |
| `fix`                    | The pull request that fixes it                                                          |
| `dryRun`                 | `true` for `verify --dry-run`                                                           |
| `outcome`                | One of the outcomes above                                                               |
| `reason`                 | Why, for `not-ready`, `refused`, `unsupported` and `failed`; `null` for the others      |
| `message`                | What to tell the developer, or what to do, in words the command wrote                   |
| `base`                   | The branch the fix goes into                                                            |
| `head`                   | The head of the fix the answer is about                                                 |
| `fixCommit`              | The commit the merge of the fix made (`verify`)                                         |
| `unblocks`               | The pull requests the merge unblocks (`list`), or that a run shows unblocked (`verify`) |
| `pullRequests`           | Each pull request the ticket lists, the fix apart, with the keys below                  |
| `record`                 | `written`, `unchanged` or `would-write` for `verify`; `null` when there is none         |
| `warnings`               | What is not as it should be and the outcome does not say                                |

Each entry of `pullRequests` holds `pullRequest`, `state`, `base`, `head` (the head the state was read at), `delivers` (the tickets it delivers, which says whose branch it is), `run` (the scan run the
state rests on), `advisories` (those that still block it), `reason` (why it is `unknown` or `red`) and `needs` (what it still needs, in words).

```json
{
  "securityUnblockVersion": 1,
  "step": "list",
  "ticket": 41,
  "fix": 20,
  "dryRun": false,
  "outcome": "ready",
  "reason": null,
  "message": "merge #20, it unblocks #12.",
  "base": "develop",
  "head": "ffffffffffffffffffffffffffffffffffffffff",
  "fixCommit": null,
  "unblocks": [12],
  "pullRequests": [
    {
      "pullRequest": 12,
      "state": "will-unblock",
      "base": "develop",
      "head": "2222222222222222222222222222222222222222",
      "delivers": [12],
      "run": 1200,
      "advisories": [],
      "reason": null,
      "needs": null
    },
    {
      "pullRequest": 13,
      "state": "other-base",
      "base": "stream/billing",
      "head": "3333333333333333333333333333333333333333",
      "delivers": [13],
      "run": null,
      "advisories": [],
      "reason": null,
      "needs": "Not unblocked by this merge: it goes into stream/billing, which needs the fix too (a sync from develop, or a fix of its own), then a new scan run."
    }
  ],
  "record": null,
  "warnings": []
}
```

### Exit codes

| Code | Meaning                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | An answer was given, whatever it says of the pull requests                                                                                           |
| `1`  | The command cannot be used (no `.saasfoundry.json`, a `--ticket` that is no ticket of the project, a `--fix` that is not a number), or a call failed |
| `2`  | A rule says no (`refused`), or the forge or the ticket tool cannot do it (`unsupported`)                                                             |

With `--json`, a command that cannot be used prints one line, `{ "securityUnblockVersion": 1, "error": "<what is wrong>" }`, and exits 1. Without `--json` it prints `Error: <what is wrong>` on the
error output.

## The declaration

```json
"security": {
  "scan": {
    "checks": ["Dependency security / Dependency security"],
    "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
    "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
  }
}
```

The shape is MoltenTerm's `ci.security`. `report.format` is one of `moltenterm`, `govulncheck`, `npm-audit` and `osv`. The command checks a declaration the way MoltenTerm does, so it never writes a
block MoltenTerm rejects.

Each entry of `checks` must run on every pull request. `sf security unblock` waits for a verdict of every declared check: one that a path filter or a branch condition leaves out of a pull request
gives it none, so `list` gives no merge message for such a fix and `verify` counts no such pull request as unblocked. Correct the declaration then.

## Examples

```bash
# What would be written?
sf security declare --dry-run
```

```bash
# .molten/project.json says something else: keep the project's declaration there
sf security declare --molten replace
```

```bash
# ... or take the file's declaration as the project's
sf security declare --molten adopt
```

```bash
# The project runs its own scan: keep it, the harness installs none
sf security scan keep
```

```bash
# Use the harness's scan instead, and remove the workflow the project's own scan lived in
sf security scan replace --remove .github/workflows/audit.yml
```

```bash
# What does the project run, and may the harness install its own?
sf security scan status
```

## See also

- [Dependency security](/guide/dependency-security) — what the scan checks, where it is declared, and what happens when the project already has a scan
- [`sf status`](/cli/sf-status) — shows the `dependency-scan` line
- [`sf update`](/cli/sf-update) — declares the scan on every update, and asks once when the project already has one
