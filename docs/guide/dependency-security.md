# Dependency security

SaaSFoundryAI installs one dependency security scan in every project it manages. The project's own CI tells the developer when a dependency has a blocking advisory, and which one, instead of a pull
request turning red for a reason nobody can read.

The scan finds the project's ecosystems (every npm lockfile with its workspaces, every Go module), runs each one's native scanner at a version the policy pins (`npm audit`, `govulncheck`), and applies
a policy that says what blocks.

## What `sf new` and `sf update` install

| File                                                | Role                                                                                 | Who owns it                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------- |
| `scripts/saasfoundry/dependency-scan.cjs`           | The scan                                                                             | The CLI: `sf update` refreshes it         |
| `scripts/saasfoundry/dependency-policy.cjs`         | The rules the scan applies and how a scanner's output becomes findings               | The CLI: `sf update` refreshes it         |
| `scripts/saasfoundry/dependency-report.schema.json` | The JSON Schema of `report.json`: what a tool can rely on when it reads the report   | The CLI: `sf update` refreshes it         |
| `security/dependencies.json`                        | The policy of the project: pinned scanners, severity, directories, reviewed findings | You: written when absent, never rewritten |
| `.github/workflows/dependency-security.yml`         | The workflow and its job, both named `Dependency security`                           | The CLI: `sf update` refreshes it         |

- A **generated project** (`sf new`) receives the five files: the monorepo root, and each repository of a multirepo. `sf update` brings them to a project generated earlier through the template
  refresh, like any new template file.
- A **harness-only project** (`sf new --profile harness`, `sf update`) receives them when it has an npm lockfile or a `go.mod`. A project with neither gets **none of the five files**, and `sf new` or
  `sf update` prints why: the scan has nothing to read. The harness module goes from version 5 to 6 with the `add-dependency-security` migration (see [Updating projects](/guide/updating-projects)). A
  project that already holds the scan from before its report gets the schema file with the next `sf update`, like any file of the harness the CLI starts to track.
- **The scan is added at install time only, for now.** A harness-only project that had nothing to scan when the harness was installed (typically `sf new --profile harness` before the first
  `npm install`) does not get the scan when a lockfile appears later. `sf update` tells it so (the project now has something to scan and carries no scan) and points here. A project that **already runs
  a scan** of its own is a different case, with a command that brings the harness's scan to it: see [A project that already has a scan](#a-project-that-already-has-a-scan).
- A file of that name that the harness did not write, or that you edited, stays as it is: the CLI's version goes to `<path>.saasfoundry.new` and you merge it. `sf update --dry-run` lists what would be
  written.

## A project that already has a scan

A project has **one** dependency scan. Two scans on one repository raise every advisory twice, and a pull request turns red for the same dependency under two check names. So before the harness
installs its own scan, it looks for one the project already has:

- a **workflow job** that runs a known scanner: `npm audit` (and `npm run audit`), `yarn audit`, `pnpm audit`, `audit-ci`, `better-npm-audit`, `govulncheck`, `snyk`, `osv-scanner`, `trivy`, the
  Anchore scan, the dependency review action and OWASP dependency-check, in any file of `.github/workflows/` (each repository of a multirepo is looked at on its own);
- a **`security.scan`** in `.saasfoundry.json`, or a **`ci.security`** in `.molten/project.json`, that names a check other than the harness's own (`Dependency security / Dependency security`).

The harness's own workflow and its own declaration never count as another scan. The detection reads the files and never runs anything.

**What happens when one is found.** The harness installs no scan beside it: not in `sf update` (the harness 5 to 6 migration and the template refresh included), not in `sf new --profile harness`. It
says which scan it found and what to do:

```text
This project already has a dependency scan (Audit / deps (.github/workflows/audit.yml, npm audit)): the harness did not add its own, so no advisory is raised twice. Ask the developer, then run
sf security scan keep (keep the project's scan) or sf security scan replace (use the harness's scan instead).
```

**You choose, once.** The answer is recorded in `.saasfoundry.json` as `security.choice` (`{ "scan": "harness" | "project", "decidedAt": "<date>" }`) and is never asked again. An interactive
`sf update` or `sf new --profile harness` asks it as one question; `sf security scan keep` and `sf security scan replace` record it from the command line. `sf security scan clear` takes it back, and
the next interactive update asks again.

| Choice                           | Effect                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keep` (`project`)               | The harness installs no scan. The scan the project runs is declared where tools read it (`security.scan`, and `ci.security` through [the declaration](#where-the-scan-is-declared)). If the harness's own scan was already installed, the command offers to remove it, and removes it only if you say yes |
| `replace` (`harness`)            | The harness's scan is installed once no other workflow runs a scan, and declared. The workflows of the project's own scan are removed only if you name or confirm them                                                                                                                                    |
| later (the interactive question) | Nothing is recorded and nothing is installed. The question comes back at the next interactive `sf update`                                                                                                                                                                                                 |

**What a scripted run does.** `sf update --non-interactive`, `--dry-run`, `--json` and `sf new --non-interactive` never install a second scan, never ask and never remove anything. They print the
notice above. `sf update --dry-run --json` reports what it found under `dependencyScan` (the recorded choice, the scans found, whether a real run would ask). `sf status` carries the same in its
`dependency-scan` line and as a `dependencyScan` warning until you decide, so an agent that reads it asks you instead of choosing.

**Replace removes only what you confirmed, and only whole files.**

- A workflow is removable when **every** job of it is a scan job: removing the file removes the scan and nothing else. The command lists each one and asks, with a default of no, or removes the ones
  you name with `--remove <path>`.
- A scan job inside a workflow that does other things (a `CI` workflow with a `build` job and an `audit` job) is **named and never edited**: the command tells you which job still runs a scan and asks
  you to remove it, then to run `sf security scan replace` again.
- Only whole-file workflows and, for `keep`, the files of the harness's own scan can be removed. A harness file you edited since the CLI wrote it is never removed: the command says so and leaves it.
- A file at a path the harness's scan needs, which the harness did not write, stays as it is, and the scan's version goes to `<path>.saasfoundry.new`.
- Nothing else is touched: the manifest and `.molten/project.json` change only through their declarations.

**The choice holds on every later `sf update`.** In a repository where the harness installs no scan (the project kept its own, nobody decided yet, or `replace` is waiting for a workflow to go), the
template refresh neither re-adds the scan's files nor rewrites the ones that are there. Where the harness's scan is installed, the refresh keeps it like any other file of the harness. A project that
decided has no warning in `sf status`.

See [`sf security scan`](/cli/sf-security#sf-security-scan) for the commands.

## The workflow

`Dependency security / Dependency security` runs on pull requests into the working branch, the release branch and every line (`rc-*`, `milestone/**` and `stream/**`, from the branch patterns of the
manifest), on pushes to the working branch, every week, and on demand. It installs the npm the policy pins, sets up Go only when the project has a `go.mod`, and runs the script with `--out`, so the
run leaves [a report](#the-report). It only reads the repository (`contents: read`) and every action it uses is pinned to a commit. The branch names come from `.saasfoundry.json`.

After the scan, three steps run whatever the scan did, a failing run included: one writes a report if the scan wrote none, one shows `report.md` in the job summary, one uploads the report as an
artifact.

The weekly run matters: an advisory published overnight can block a project that did not change.

## Where the scan is declared

A tool that reads your project's CI should not have to guess which check is the scan, or where its report is. SaaSFoundryAI declares it in two places, in the shape of MoltenTerm's `ci.security`:

| File                   | Key             | Written                                                                  |
| ---------------------- | --------------- | ------------------------------------------------------------------------ |
| `.saasfoundry.json`    | `security.scan` | Always, once the harness's scan is installed                             |
| `.molten/project.json` | `ci.security`   | Only when the repository already has that file: the CLI never creates it |

```json
"security": {
  "scan": {
    "checks": ["Dependency security / Dependency security"],
    "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
    "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
  }
}
```

- `checks` names the check the installed workflow produces, `<workflow name> / <job name>`, as a pull request lists it. A check named here must run on every pull request: `sf security unblock` waits
  for a verdict of each one.
- `report` says where a failed run leaves its report: the artifact (a glob, because its name carries the run number), the file inside it and its format.
- `dependencyfiles` are the files, beside the usual manifests and lockfiles, whose change counts as a dependency change: the policy, and the script and policy module that read it.

A tool that reads either file follows the scan without asking you. The declaration is built from the installer's own names, so it cannot drift from the workflow.

**When it is written.** `sf new` (both profiles), every `sf update` and `sf security declare` write it, and only where the harness's own scan is installed: its script, and the workflow that runs it
under the names above. A project that wrote its own `Dependency security` workflow is not declared as the harness's. The step is idempotent, and a second run changes nothing. In a multirepo each
repository has its own manifest and its own `.molten/project.json`, declared one by one.

**It never overwrites silently.** A `security.scan` the manifest already holds is never replaced by the harness's. When `.molten/project.json` already declares a `ci.security` that says something
else, both declarations are shown and you choose:

| Choice    | Effect                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------- |
| `replace` | `.molten/project.json` takes the project's declaration. Only `ci.security` is rewritten        |
| `adopt`   | `.saasfoundry.json` records the declaration of `.molten/project.json`; the file is not touched |
| `leave`   | Both stay as they are. `leave` is asked again at the next interactive `sf update`              |

An interactive `sf update` asks. A non-interactive one, `sf update --dry-run` and `sf new` never ask: they write nothing and print both declarations with the command to run,
`sf security declare --molten <replace|adopt|leave>`. A `.molten/project.json` that cannot be read, or that is a link, is never written and the update says so. The edit changes `ci.security` and
nothing else: the rest of the file, its layout included, stays byte for byte, and the result is parsed again before it is written.

**Reading it.** `sf status` shows a `dependency-scan` line with the declared check, its report and whether `.molten/project.json` says the same; `sf security status` prints the details. See
[`sf security`](/cli/sf-security).

## What blocks

| Finding                                                                       | Result                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------- |
| High or critical (`failOn`), in a dependency that ships with the project      | **Blocks**: exit code 1                         |
| Moderate or low, in a runtime dependency                                      | Reported, does not fail                         |
| In a development-only dependency (`devDependencies` and what only they need)  | Reported, does not fail                         |
| In a documentation-only dependency (a directory listed in `documentation`)    | Reported, does not fail                         |
| A Go vulnerability the project's code imports or requires but never calls     | Reported, does not fail                         |
| A Go vulnerability the project's code calls (`govulncheck` gives no severity) | **Blocks**                                      |
| A finding the policy records as reviewed, until its expiry date               | Reported as reviewed, does not fail             |
| A reviewed finding past its expiry date                                       | **Blocks** again, the day after the expiry date |

For npm, "runtime" is read from the lockfile: a package reached from a workspace's `dependencies`, `optionalDependencies` or required peers is runtime; one only reached through `devDependencies` is
development; one only reached from a workspace under a `documentation` directory is documentation. What the lockfile cannot place counts as runtime, so the scan never hides a finding it could not
classify.

A finding that blocks is not always the pull request's doing: an advisory published overnight turns the scan red on every open pull request. `sf security classify` reads the report of the failing run
and the pull request's diff, and says which blocking advisories the pull request brings and which are a shared blocker (see [`sf security classify`](/cli/sf-security#sf-security-classify)). A shared
blocker is filed once ([`sf security ticket`](/cli/sf-security#sf-security-ticket)) and fixed in one pull request, and [`sf security unblock`](/cli/sf-security#sf-security-unblock) says which pull
requests its merge unblocks, then checks each of them with a run that holds the fix.

## Exit codes and statuses

| Exit code | Status                  | Meaning                                                                                    |
| --------- | ----------------------- | ------------------------------------------------------------------------------------------ |
| 0         | `reported-only`         | Every scanner ran and nothing blocks                                                       |
| 1         | `blocked-policy`        | Every scanner ran and at least one finding blocks                                          |
| 2         | `scanner-input-failure` | Part of the scan could not run: **never 0**. The findings of what did run are still listed |

The status names are the ones MoltenTerm's own scan reports, so a tool that reads one reads the other. Earlier versions of the scan named the first two `pass` and `blocked`; `sf update` brings the
script, and with it the names, and a workflow that read `status` must read `exitCode`, which never changed.

A scan that cannot run exits 2 whatever it found elsewhere. The reasons are named: no policy file, an invalid policy, no lockfile for a `package.json` that declares dependencies (`missing-lockfile`),
a lockfile older than version 2, an npm or a `govulncheck` of another version than the pinned one (`scanner-version`), a registry or a vulnerability database that did not answer, a scanner that timed
out. An `npm audit` the registry did not answer is tried once more before it counts. A project with no npm lockfile and no `go.mod` is `no-ecosystem`.

The scan prints a summary. With `--json` it prints the whole result instead: status, exit code, coverage, findings, reasons. It never prints an absolute path, an environment value or a token.

```bash
node scripts/saasfoundry/dependency-scan.cjs            # summary
node scripts/saasfoundry/dependency-scan.cjs --json     # the result as JSON
node scripts/saasfoundry/dependency-scan.cjs --root ../other-project
node scripts/saasfoundry/dependency-scan.cjs --out security-report   # the report files, in an empty directory
```

## The report

With `--out <directory>` the scan writes its report there, **whatever the verdict**: a pass, a block and a scan that could not run all leave the same files.

| File          | For      | Holds                                                                                                                                        |
| ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `report.json` | A tool   | The result: status, exit code, coverage, findings, reasons, notes, and the list of the raw outputs. Its format is the one `moltenterm` reads |
| `report.md`   | A person | The same result in Markdown: the status, what was scanned, the blocking findings first, the reviewed and the reported ones                   |
| `raw/*.json`  | A person | The output of each native scanner (`npm audit`, `govulncheck`), redacted, for when the summary is not enough                                 |

The directory must be absent or empty: the scan refuses one that holds a file, with exit 2 and before it scans anything, so a report never mixes with another run's files. It writes `report.json` last,
as a whole file, so a reader that finds it finds a complete report. If it cannot write the files, it exits 2, never 0.

**A finding** carries what a reader needs to act on it: `id`, `package`, `version`, `fixedVersion`, `severity`, `title`, `surface` (`shipped-runtime`, `developer-build-install` or `docs-only`),
`published` (the day, for a Go advisory), and `verdict` (`blocked` or `reported`). It also carries what the policy did with it: `disposition` (`blocking`, `reviewed` or `reported`), `why`, the review
when there is one, and the `location` of the lockfile or module it comes from. A reviewed finding is `reported`, never `blocked`, until its review expires.

**The schema** is `scripts/saasfoundry/dependency-report.schema.json` (JSON Schema draft-07). It is the contract of the report: every field it holds, the three statuses and the exit code each one goes
with, and the rule that a path is relative to the project. The scan writes no absolute path, environment value or token in any of the files, and the schema refuses a path that is absolute, that starts
with `~` or `file:`, or that leaves the project.

**A scan that could not start** still leaves a report. If the script crashes, or cannot load its policy module, it writes a minimal `scanner-input-failure` report that says why. If it never ran at all
(a step before it failed, the job timed out), the workflow writes that report itself. The artifact is never empty, and a missing report never reads as a pass.

### In CI

The workflow writes the report to the runner's temporary directory, outside the checkout, so the scan never reads its own output, and then:

- shows `report.md` in the **job summary**, so the verdict is on the run page without downloading anything. The Markdown is bounded: a project with thousands of findings lists the first 40 of each
  group and says how many more `report.json` holds;
- uploads the directory as the artifact **`dependency-security-<run number>-<run attempt>`**, with `report.json` at its root, for **30 days**. A re-run of the job uploads under a name of its own, and
  a reader that wants the reports of a project matches `dependency-security-*`. The upload fails the step when there is nothing to upload, instead of warning.

The report steps run on a failing run too: a blocked run is exactly the one whose report is read.

Download an artifact with the GitHub CLI:

```bash
gh run download <run id> --name dependency-security-<run number>-<run attempt>
```

A tool that reads these reports needs nothing from the project but this: the artifact name, `report.json` at its root, and the format name `moltenterm`.

## The policy file

`security/dependencies.json`, format version 1. A key the scan does not know is an error, so a typo never silences the policy.

```json
{
  "version": 1,
  "scanners": { "npm": "11.21.3", "govulncheck": "v1.10.0" },
  "failOn": "high",
  "documentation": [],
  "exclude": [],
  "reviewed": []
}
```

| Key                    | Meaning                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scanners.npm`         | The npm the scan runs. A full version (`11.21.3`) or a prefix (`11`, any 11.x). The workflow installs it; any other npm is exit 2                                                                                                                                                                                                                     |
| `scanners.govulncheck` | The exact `govulncheck` version, installed with `go install` before the scan                                                                                                                                                                                                                                                                          |
| `failOn`               | The lowest severity that blocks: `low`, `moderate`, `high` (default) or `critical`. A finding of unknown severity counts as meeting it                                                                                                                                                                                                                |
| `documentation`        | Directories whose dependencies only serve the documentation. A finding there is reported, not blocking                                                                                                                                                                                                                                                |
| `exclude`              | Directories where the scan looks for no lockfile, no `go.mod` and no `package.json`: a test fixture, a template. It does not exclude an npm workspace that a lockfile lists: that workspace is audited with its lockfile, wherever it is. A `package.json` with dependencies and no lockfile, outside the excluded directories, is `missing-lockfile` |
| `reviewed`             | Findings you accept for now, each with `advisory` (a GHSA, CVE or GO id), `reason` and `expires` (a date, `YYYY-MM-DD`)                                                                                                                                                                                                                               |

```json
"reviewed": [
  {
    "advisory": "GHSA-xxxx-xxxx-xxxx",
    "reason": "The vulnerable function is never called; upgrade tracked in #123",
    "expires": "2027-01-31"
  }
]
```

A review accepts the finding through its `expires` date, and the finding blocks again the next day (UTC). The scan notes a review that matches no finding and one that expires within two weeks. Review
the finding, do not silence it: the reason is what the next reader sees.

### Bump first, review otherwise

A blocking finding is fixed by moving the dependency to its fixed version or later. For a transitive dependency, update the parent that asks for it or refresh the lockfile, and use an `overrides`
entry only as a last resort. For the Go standard library, change the `go` or `toolchain` line of the root `go.mod`; a project with no root `go.mod` is scanned with the latest stable Go (see
[Known gaps](#known-gaps)), so no such line changes the result: scan again once a stable Go holds the fix, or review until then. When a bump works in some places and not in others, bump wherever it
can be and name in the review the location that cannot.

A review is for what cannot be bumped: there is no fix, or the bump breaks the build. **A report with no fixed version is no proof that there is no fix**: npm can have one for a range that names no
version, typically for a transitive package. Before you review, read the advisory, and the `fixAvailable` field of `npm audit --json`. A `false` there is no proof either, since npm gives one value per
package and not per path, and the fix it proposes can be a major change or an older version of the parent. The `reason` of a review says why the finding does not apply or what breaks, and its
`expires` is at most **90 days** ahead. In the fix of a shared blocker, the agent follows the same rule and says for each advisory which of the two it did, in a comment on the ticket and in the
description of the fix's pull request.

The scan does not refuse a review that breaks this rule, so a policy a project already has keeps working. It adds a note to the report for:

- a review that runs more than 90 days ahead;
- a review that accepts a blocking finding with a fixed version, or one npm says it has a fix for. The note names the packages, with their location outside the root. No scan can tell whether that bump
  breaks the build, so read the reason.

A review without a `reason` or an `expires` date is an invalid policy (exit 2).

The scan skips `node_modules`, `vendor`, `testdata`, `dist`, `coverage`, hidden directories and symbolic links.

## Network

The scan downloads its pinned scanners (the npm registry for npm, the Go module proxy for `govulncheck`) and sends the package coordinates to the advisory databases (the npm registry's audit endpoint,
`vuln.go.dev`). No other project data leaves the runner.

## Known gaps

- **`npm audit` only sees the lockfile.** A copy of a library bundled inside a package is invisible to it: for example the DOMPurify that the Monaco editor embeds is not a package of the tree, so an
  advisory on DOMPurify is not reported against it. The scan cannot find what no lockfile lists. Keep such bundles in mind when you read a green result, and track them by hand (a `reviewed` entry
  cannot cover what is never reported).
- npm lockfiles only: a project that uses `yarn.lock` or `pnpm-lock.yaml` has no npm lockfile, so a harness-only project of that kind gets none of the scan's files, and a `package.json` of it that
  declares dependencies is `missing-lockfile` when the scan runs.
- Go: the scan analyses the host platform of the runner; code compiled only for another platform is not analysed.
- Go toolchain: `govulncheck` judges the standard library against the Go it runs on. The workflow sets up the Go that the root `go.mod` asks for. A project with several modules, or modules only in
  subdirectories, is judged against one toolchain for all of them (the root one, else the latest stable): the policy cannot pin a Go version per module.
- The workflow runs on `ubuntu-latest`; the script is not tested on Windows.

## The lifecycle lane of this repository

The Docker lifecycle lane used to run an `npm audit` of its own on each generated project. It now runs the scan the generated project carries, so the lane and the project share one policy: a high
runtime advisory in a generated project fails the lane exactly as it fails the project's own CI. This repository also runs the same scan on itself, with its policy in `security/dependencies.json`.

The lane runs the scan with `--out` and reads what it leaves, as the project's CI does: it checks `report.json` against the schema the project carries, expects `report.md` and each raw output the
report lists, and decides on the report's `exitCode`, never on a status name. A report that does not validate is an error of the lane, so a scan that changes its format cannot go unseen.
