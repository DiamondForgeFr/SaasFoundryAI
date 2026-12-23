# sf security

Declare the project's dependency security scan where tools read it.

The harness installs one scan in every project it manages (see [Dependency security](/guide/dependency-security)). `sf security` records which check is that scan and where its report is, in
`.saasfoundry.json` (`security.scan`) and, when the repository has one, in `.molten/project.json` (`ci.security`, the declaration MoltenTerm reads). A tool that reads either follows the scan without
asking you.

`sf new` and every `sf update` already do this. `sf security declare` is the command that resolves what they only reported.

A project has one dependency scan. When it already runs its own, `sf security scan` records whether it keeps it or uses the harness's (see
[A project that already has a scan](/guide/dependency-security#a-project-that-already-has-a-scan)).

When the scan fails a pull request, `sf security classify` says whether the pull request owns the advisories that block it or shares them with every other pull request.

## Usage

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
sf security classify --pr <number> --check <name> [--json]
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
