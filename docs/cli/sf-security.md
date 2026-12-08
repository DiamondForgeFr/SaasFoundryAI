# sf security

Declare the project's dependency security scan where tools read it.

The harness installs one scan in every project it manages (see [Dependency security](/guide/dependency-security)). `sf security` records which check is that scan and where its report is, in
`.saasfoundry.json` (`security.scan`) and, when the repository has one, in `.molten/project.json` (`ci.security`, the declaration MoltenTerm reads). A tool that reads either follows the scan without
asking you.

`sf new` and every `sf update` already do this. `sf security declare` is the command that resolves what they only reported.

A project has one dependency scan. When it already runs its own, `sf security scan` records whether it keeps it or uses the harness's (see
[A project that already has a scan](/guide/dependency-security#a-project-that-already-has-a-scan)).

## Usage

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <path>...] [--molten <choice>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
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
