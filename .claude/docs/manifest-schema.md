# `.saasfoundry.json` — Manifest Schema

Every SaaSFoundryAI skill reads its configuration from a single manifest at the project root: **`.saasfoundry.json`**. This file is the project's source of truth — never hardcode branch names, project
URLs, or backend names inside a skill or script.

## Read snippets (copy-paste for skill scripts)

```bash
# Workflow plumbing
jq -r '.workflow.tool'                .saasfoundry.json   # github-projects | jira | notion | linear
jq -r '.workflow.workingBranch'       .saasfoundry.json   # default branch for feature work
jq -r '.workflow.prTargetBranch'      .saasfoundry.json   # target of feature PRs
jq -r '.workflow.releaseBranch'       .saasfoundry.json   # target of release PRs
jq -r '.workflow.projectUrl'          .saasfoundry.json   # GitHub Projects URL (github-projects only)
jq -r '.workflow.branchNaming.feature' .saasfoundry.json  # e.g. "feature/{N}-{description}"
jq -r '.workflow.commitFormat.pattern' .saasfoundry.json  # e.g. "<type>(#<ticket>): <description>"
jq -c '.workflow.ticketKey // null'     .saasfoundry.json  # { "style": "key", "projectKey": "PROJ" }: absent means number style (see "Ticket key" below)
jq -c '.workflow.jira // null'          .saasfoundry.json  # { "statuses", "types", "subtaskType" }: the Jira ids of each status and type (see "Jira mapping" below)

# Line settings — absent means the default shown (see "Line settings" below)
jq -r '.workflow.lines.sync // "rebase"'                      .saasfoundry.json  # rebase | merge: how a line is updated on the line before it
jq -r '.workflow.lines.land // "merge"'                       .saasfoundry.json  # merge | rebase: how a milestone line lands on the working branch
jq -c '.workflow.lines.streams // []'                         .saasfoundry.json  # [{ "name", "label", "milestones"? }]
jq -r '.workflow.branchNaming.milestone // "milestone/{version}"' .saasfoundry.json  # branch of a milestone line
jq -r '.workflow.branchNaming.stream // "stream/{name}"'      .saasfoundry.json  # branch of a stream line

# CI overflow — absent means nothing overflows (see "CI overflow" below)
jq -c '.ci.overflow // null'                                  .saasfoundry.json  # { "to": "github", "when": "loaded" }: where the jobs may go when this computer is loaded

# CI placement — absent means the default shown (see "CI placement" below); trust it only while `sf ci placement` reports no "state" issue
jq -r '.ci.placement.prReady // "local"'                      .saasfoundry.json  # github | local | <machine label>: where the check of the project's own pull requests runs (a fork's never follow it)
jq -r '.ci.placement.agentTests // "local"'                   .saasfoundry.json  # where an agent's tests run while it codes
jq -r '.ci.placement.nightly // "github"'                     .saasfoundry.json  # where the nightly full suites run
jq -r '.ci.placement.release // "github"'                     .saasfoundry.json  # where the release builds run
jq -c '.ci.resources.machines // []'                          .saasfoundry.json  # the machines lent to the CI: label, platform, trusted, commitment, via
jq -r '.ci.resources.machines[]? | select(.label == "mac-mini") | .via // "executor"' .saasfoundry.json  # how a machine is driven: executor (default) | runner
jq -r '.ci.needs.release.secrets // false'                    .saasfoundry.json  # whether the release builds use secrets, so they go only where secrets may go
jq -r '.ci.resources.github.trusted // false'                 .saasfoundry.json  # whether the project keeps its secrets in GitHub's encrypted secrets

# SRS wiring
jq -r '.tools.srs.enabled'            .saasfoundry.json   # true | false
jq -r '.tools.srs.backend'            .saasfoundry.json   # notion | atlassian | local-markdown
jq -r '.tools.srs.rootPage.id'        .saasfoundry.json   # root page / parent container ID
jq -r '.tools.srs.scan.exclude[]'     .saasfoundry.json   # gitignore-style patterns

# Output language of AI-produced artefacts — absent means "en"
jq -r '.language.srs          // "en"' .saasfoundry.json  # SRS pages
jq -r '.language.tickets      // "en"' .saasfoundry.json  # tickets and their comments
jq -r '.language.codeComments // "en"' .saasfoundry.json  # code comments and commit messages
```

## Fields read by each skill

| Skill                     | Field                           | Purpose                                                                                                                                                                                                                                              |
| ------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sf-workflow`             | `workflow.tool`                 | Routes CLI calls to the right tool adapter                                                                                                                                                                                                           |
| `sf-workflow`             | `workflow.workingBranch`        | Default branch for `git checkout -b feature/...`                                                                                                                                                                                                     |
| `sf-workflow`             | `workflow.prTargetBranch`       | Default PR target                                                                                                                                                                                                                                    |
| `sf-workflow`             | `workflow.branchNaming.feature` | Pattern for feature branches                                                                                                                                                                                                                         |
| `sf-workflow`             | `workflow.commitFormat.pattern` | Enforced by commitlint hook                                                                                                                                                                                                                          |
| `sf-tool-github-projects` | `workflow.projectUrl`           | GitHub Projects V2 URL (org or user)                                                                                                                                                                                                                 |
| `sf-tool-github-projects` | `workflow.workingBranch`        | Used by `create-pr` to target the right base                                                                                                                                                                                                         |
| `sf-tool-github-projects` | `workflow.statuses`             | Status options declared on the board                                                                                                                                                                                                                 |
| `sf-tool-github-projects` | `workflow.issueTypes`           | Native GitHub Issue Type chips (sf-epic/sf-story/sf-task/sf-issue/sf-spike) — org-level. The `sf-` prefix avoids collisions with vanilla Epic/Story/Task types defined elsewhere in the org and sidesteps the GitHub-reserved singular `Issue` name. |
| `sf-workflow`             | `tools.srs.backend`             | Enables SRS gating on `create-ticket`, `create-subtask` and `create-epic` (Rule 8, `ticket-rules.sh`)                                                                                                                                                |
| `sf-srs`                  | `tools.srs.backend`             | Resolves which `SrsAdapter` to instantiate                                                                                                                                                                                                           |
| `sf-srs`                  | `tools.srs.rootPage.id`         | Default root container for drafters / eval                                                                                                                                                                                                           |
| `sf-srs`                  | `tools.srs.enabled`             | Gates the conversational eval hook                                                                                                                                                                                                                   |
| `sf-srs`                  | `tools.srs.scan.exclude`        | Extra exclusion patterns on top of `.gitignore` + `.srsignore`                                                                                                                                                                                       |
| `sf-srs`                  | `language.srs`                  | Language of the SRS pages it writes — absent means `en`                                                                                                                                                                                              |
| `sf-workflow`             | `language.tickets`              | Language of ticket bodies and comments — absent means `en`                                                                                                                                                                                           |
| `sf-workflow`             | `language.codeComments`         | Language of code comments and commit messages — absent means `en`                                                                                                                                                                                    |

## Canonical shape

```jsonc
{
  "version": "x.y.z",
  "projectName": "my-saas-app",
  "structure": "multirepo | monorepo | cli",
  // Present only after explicit, fingerprinted adoption of a pre-manifest release.
  "adoption": {
    "kind": "legacy",
    "sourcePackage": "saasfoundry-cli",
    "sourceVersion": "1.0.0-beta",
    "sourceIntegrity": "sha512-...",
    "layout": "multirepo",
    "planFingerprint": "<sha256>",
    // Cleared only after the first current-template comparison succeeds.
    "refreshPending": true
  },
  // Present only in the independent API/web checkouts of a multirepo project.
  // Profile transitions remain coordinated by the root project.
  "projection": { "kind": "multirepo-child", "rootProjectName": "my-saas-app", "app": "api | web" },
  "mainBranch": "main | master", // git main branch chosen at sf new; absent on older manifests — fall back when reading
  // Existing files that matched a technical template during adoption but stay user-owned.
  "unmanagedPaths": ["path/to/pre-existing-compatible-file"],
  "language": {
    // Language of what the AI writes, per surface. Optional, and so is every key:
    // an absent block means English everywhere. Split by surface because a French
    // SRS can legitimately coexist with English code comments.
    "srs": "en",
    "tickets": "en",
    "codeComments": "en"
  },
  "workflow": {
    "tool": "github-projects",
    "template": "SaaSFoundry AI",
    "projectUrl": "https://github.com/orgs/<owner>/projects/<N>",
    "workingBranch": "develop",
    "prTargetBranch": "develop",
    "releaseBranch": "master",
    "branchNaming": {
      "feature": "feature/{N}-{description}",
      "fix": "fix/{N}-{description}",
      "release": "rc-{version}",
      // Optional: absent means the default shown. See "Line settings".
      "milestone": "milestone/{version}",
      "stream": "stream/{name}"
    },
    // Optional, and so is every key: absent means the default shown. See "Line settings".
    "lines": {
      "sync": "rebase",
      "land": "merge",
      "streams": [{ "name": "skylode", "label": "stream:skylode", "milestones": ["Skylode 1", "Skylode 2"] }]
    },
    "commitFormat": {
      "pattern": "<type>(#<ticket>): <description>",
      "requireTicket": true,
      "types": ["feat", "fix", "docs", "style", "refactor", "perf", "test", "chore", "ci", "build", "revert"]
    },
    "statuses": [
      { "name": "Backlog", "color": "GRAY" },
      { "name": "Ready", "color": "YELLOW" },
      { "name": "In progress", "color": "BLUE" },
      { "name": "AI testing", "color": "PURPLE" },
      { "name": "Human testing", "color": "ORANGE" },
      { "name": "In review", "color": "PINK" },
      { "name": "Done", "color": "GREEN" }
    ],
    "issueTypes": [
      { "name": "sf-epic", "description": "Grouper for related sf-stories/sf-tasks (no PR, no branch)", "color": "PURPLE" },
      { "name": "sf-story", "description": "Delivers user-observable value", "color": "BLUE" },
      { "name": "sf-task", "description": "Delivers a technical action", "color": "GRAY" },
      { "name": "sf-issue", "description": "Defect or unexpected behavior to investigate and fix", "color": "RED" },
      { "name": "sf-spike", "description": "An idea to explore, which ends on a decision (no PR, no branch)", "color": "YELLOW" }
    ]
  },
  "tools": {
    "srs": {
      "enabled": true,
      "backend": "notion",
      "rootPage": { "id": "<uuid>", "url": "https://...", "name": "<human-name>" },
      "scan": { "exclude": ["scaffolds/", "docs/"] }
    },
    "tracker": { "name": "github-projects" },
    "docs": { "name": "notion", "account": "default" },
    "design": [{ "name": "figma", "account": "work" }]
  },
  "security": {
    // The dependency security scan, declared where tools read it (#1386): the shape of MoltenTerm's `ci.security`. Optional.
    "scan": {
      "checks": ["Dependency security / Dependency security"],
      "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
      "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
    },
    // Whose scan the project runs, once the developer said so (#1387): "harness" or "project" (it keeps its own). Absent means not asked. Optional.
    "choice": { "scan": "project", "decidedAt": "2026-12-08T09:00:00.000Z" }
  },
  // Where each kind of CI work runs (#1415) and where the jobs may go when this computer is loaded (#1456). Optional: absent means the defaults
  // of "CI placement" and no overflow. See "CI placement" and "CI overflow".
  "ci": {
    "resources": { "github": {}, "local": {} },
    "policy": { "mode": "fixed" },
    "placement": { "agentTests": "local", "prReady": "local", "nightly": "github", "release": "github" },
    "overflow": { "to": "github", "when": "loaded" }
  }
}
```

`modules.harness.tests.maxConcurrentFullRuns` (#1330, a whole number from 1 to 16) is how many full test runs of delegated agents (`sf ci queue run`) may go at once in the clone. Absent means 1; only
`sf ci queue limit` writes it. The key is optional and additive, so it ships without a migration (`manifestVersion` is unchanged); the reader `readQueueLimit` (`src/ci/queue-limit.ts`) reads an
unusable value as the default and reports it.

> `tools.{tracker,docs,design}` is the tools-first selection registry (FR-CONFIG-ENGINE-04): one selected entry-point tool per category (`design` is a list). Additive and optional — readers fall back
> to `workflow.tool` (tracker) and `tools.srs.backend` (docs) when the registry is absent. Connection status (ok/warn) is recomputed live by `sf status`, never persisted here.

> `security.scan` is written by `sf new`, `sf update` and `sf security declare`, only when the harness's own dependency scan is installed (or the manifest already holds a declaration). It is the same
> declaration as `ci.security` of `.molten/project.json`, which the CLI keeps in step when that file exists and never creates. Additive and optional, so it ships without a migration.
>
> `security.choice` is written only by `sf security scan keep|replace` (or the question `sf update` and `sf new` ask once, which calls the same code), never by hand, and `sf security scan clear` takes
> it back. While it is absent and the project already runs a dependency scan, the harness installs no second one. Additive and optional, so it ships without a migration.

## Ticket key

`workflow.ticketKey` says how a ticket is written. In **number style** it is a GitHub issue (`#12`); in **key style** it carries one project key per repository (`PROJ-12`), as Jira numbers its issues.
Change it with `sf workflow set-ticket-key <KEY | --number>`, never by hand: `workflow.commitFormat.pattern`, commitlint and the branch guard must follow it, and the command writes them together.

| Manifest                                   | Read as                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| no `workflow.ticketKey`, or `null`         | number style                                                                            |
| `{ "style": "number" }`                    | number style (`sf workflow validate` reports a `projectKey` beside it, which is unused) |
| `{ "style": "key", "projectKey": "PROJ" }` | key style                                                                               |
| anything else                              | refused, never read as number style                                                     |

`projectKey` matches `^[A-Z][A-Z0-9_]+$`. Key style is refused with `workflow.tool: github-projects`, whose tickets are GitHub issues. Absent means the behaviour a project has today, so the field
needs no migration.

## Jira mapping

`workflow.jira` says which Jira status stands for each status of `workflow.statuses`, and which Jira issue type for each type of `workflow.issueTypes`. Ids decide; `name` is there for the reader of
the manifest, and no code compares it. The project key stays in `workflow.ticketKey.projectKey`. No command writes the block yet.

A Jira project has no `workflow.projectUrl`: the site stays with the token, outside the repository. A manifest that still holds one is read, and no command shows the URL or copies it. `sf status`
warns (`jira-site`) until the field is removed, which `sf update` does when it can read the project key in it, and the `Project URL` line that an earlier version wrote in the workflow section of the
instructions too. A manifest that is not valid JSON is reported as such.

```json
"jira": {
  "statuses": { "Backlog": { "id": "10001", "name": "To Do" }, "Done": { "id": "10005", "name": "Done" } },
  "types": { "sf-epic": { "id": "10010" }, "sf-story": { "id": "10011" }, "sf-task": { "id": "10012" }, "sf-issue": { "id": "10013" } },
  "subtaskType": { "id": "10014" }
}
```

`sf workflow validate` names each fault, and the Jira adapter refuses the block with the same words:

- an id is a string of digits, and any key other than those above is refused;
- a name (the key of a status or a type, and `name`) takes 1 to 255 characters. It is refused with a control character, `://`, `@`, `ATATT` in any case (how an Atlassian token starts), or a dot
  followed by a word of two letters or more, which is how a site ends. "v1.2 ready", "Q.A." and "To do." are taken; "Node.js review" is refused, so rename such a status in `workflow.statuses`, or
  leave its `name` out. A secret of another form is not recognised;
- a message never repeats a refused value, a key that is no plain word, or a name with more than 32 characters in a row without a space;
- every status of `workflow.statuses` has an entry (its case is ignored), no entry names another status, and no two statuses share an id;
- `sf-epic`, `sf-story`, `sf-task` and `sf-issue` have an entry. The other types may share an id, but `sf-epic`, `sf-spike` when it has an entry, and `subtaskType` each have their own: a spike that
  shares one would be read as the other type;
- a type is written in one way in `workflow.issueTypes` and `types`: two names that differ only by case are refused, since the workflow reads a type without its case;
- the block is refused beside a `workflow.tool` other than `jira`.

Another declared type with no entry is not a fault: a ticket of that type cannot be created in Jira. The block is optional and additive, so it needs no migration.

## Line settings

A project that works on release, milestone or stream lines chooses once how they behave, and the tools that act on lines (the CLI, the agents, MoltenTerm) follow that choice. The manifest holds the
**settings only, never the lines**: each line branch carries its own copy of the manifest, so a release, a milestone or a stream recorded here would make the copies diverge. The lines themselves are
read from the branches of the repository. MoltenTerm reads these keys and never writes them.

| Key                               | Values                                   | Default when absent   | What it sets                                                                                                                      |
| --------------------------------- | ---------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.lines.sync`             | `rebase`, `merge`                        | `rebase`              | How a line is updated on the line before it                                                                                       |
| `workflow.lines.land`             | `merge`, `rebase`                        | `merge`               | How a milestone line lands on the working branch: a merge commit after a final rebase (`merge`), or a rebase for a linear history |
| `workflow.lines.streams`          | a list of `{ name, label, milestones? }` | none                  | The work streams of the project                                                                                                   |
| `workflow.branchNaming.milestone` | a pattern with one `{version}`           | `milestone/{version}` | The branch of a milestone line                                                                                                    |
| `workflow.branchNaming.stream`    | a pattern with one `{name}`              | `stream/{name}`       | The branch of a stream line                                                                                                       |

- **Absent means the default.** A manifest without these keys reads with the defaults above, and `sf new` and the presets do not write them out: the table is the contract every tool applies. Adding
  them needs no migration (`manifestVersion` is unchanged).
- **`workflow.branchNaming.release` is unchanged:** a release line stays `rc-{version}`. A pattern holds its one placeholder and no other, and no space.
- **A stream** has a `name`, a `label` and optionally `milestones`. The `name` is the `{name}` of its branch and must be safe in a ref and in a label: lower-case letters and digits, joined by one `.`,
  `_` or `-` (`skylode`, `platform-2`), and unique in the list. The `label` is the label that the tickets of the stream carry in the ticket tool (`stream:skylode`): `base-branch` matches it, and
  `sf workflow line create --stream` makes it. `milestones` lists the forge milestone **titles** the stream owns, written as the forge spells them: a stream's milestones are free titles (`Skylode 1`),
  not versions.
- **Ticket pull requests into a line** keep the project's merge method: `sync` and `land` govern the lines, not the tickets.
- **A value that does not hold.** The schema refuses an unknown `sync` or `land`, a pattern without its one placeholder and a malformed stream. The CLI does not run the schema when it reads the
  manifest: a hand-edited value that does not hold is read as its default, and `sf workflow validate` reports it.

## CI placement

A project says where each kind of its CI work runs: the tests an agent runs while it codes (`agentTests`), the check that makes a pull request ready (`prReady`), the nightly full suites (`nightly`)
and the release builds (`release`). The manifest says **where the work runs, never how to reach the machine**: MoltenTerm and the CLI read these keys, and `sf ci policy set` is the one command that
writes them (`sf ci placement` shows the result and why, `sf ci resources list` the declared resources).

| Key                                                           | Values                                                   | Default when absent                  | What it sets                                                                                                                              |
| ------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.resources.github.plan`                                    | `free`, `pro`, `team`, `enterprise`                      | not stated                           | The GitHub plan of the repository's owner. Optional, and only recorded for now                                                            |
| `ci.resources.github.trusted`                                 | `true`, `false`                                          | `false`                              | Whether the project keeps its secrets in GitHub's encrypted secrets, so a job that uses them may run there                                |
| `ci.resources.machines[]`                                     | `{ label, platform, trusted, arch?, commitment?, via? }` | no machine                           | A machine the developer lends to the CI                                                                                                   |
| `ci.needs.<kind>`                                             | `{ secrets?, platform?, arch? }`                         | no need                              | What a kind of work needs of the resource it runs on: secrets, a platform (`linux`, `macos`, `windows`), an architecture (`x64`, `arm64`) |
| `ci.policy.mode`                                              | `fixed`, `auto`                                          | `fixed`                              | How the placement is chosen. The schema accepts `auto`; the CLI refuses it until a later release                                          |
| `ci.policy.resource`                                          | `github`, `local`, a declared machine label              | none                                 | The resource every kind of work runs on under `fixed`                                                                                     |
| `ci.placement.agentTests`, `.prReady`, `.nightly`, `.release` | `github`, `local`, a declared machine label              | `local`, `local`, `github`, `github` | Where each kind of the project's own work runs. A fork's pull requests never follow it                                                    |

- **Absent means the default of its kind.** The defaults are what the project did before the placement existed: the agent's tests and the pull-request-ready check on this computer, the nightly suites
  and the release builds on GitHub. `sf new` and `sf update` record them (migration `005-declare-ci-placement`, manifest version 5), and a manifest that has not been migrated yet reads the same
  values, so nothing changes for a project until its owner runs `sf ci policy set`.
- **`github` and `local` are always resources.** `github` is the repository's own runners and `local` is this computer, whichever one drives the ticket; neither needs a `machines` entry, and `local`
  is never a machine of the list.
- **A machine is named, never located or unlocked.** An entry holds a `label`, a `platform` (`linux`, `macos`, `windows`), a `trusted` flag (whether secrets such as signing keys may go there), an
  optional `arch` (`x64`, `arm64`) and an optional `commitment`: `maxCores`, `maxMemoryGb`, `maxDiskGb`, `lowPriority`, `maxLoadPerCore` (the one-minute load average per core above which no job
  starts, above 0 and at most 16), `windows`, a list of `{ days, from, to }` with `from` and `to` as `HH:MM` (a window may cross midnight, and belongs to the day it opens), `timezone` (the IANA name
  the windows are written in, the clock of the machine when absent) and `protect`, a list of `{ label, maxResponseMs }` (a site the machine also serves, named by a label with a response time of 50 to
  60000 ms, never by its URL) and `whenBusy` (`wait`, the default when absent, or `next`: what an executor does with a job when the machine is busy, and only an executor reads it; `next` sends it to
  the next resource that `sf ci placement --json` lists in `kinds[].allowed` for the job's kind, and to none outside that list). No address, host name, user, key or token is ever recorded: how to
  reach the machine stays in the developer's SSH configuration or the executor's own configuration, and a repository other people clone never holds it. An optional `via` says how the machine is
  driven: `executor` (the default) when an executor such as MoltenTerm drives it over SSH and publishes the `local-<job>` statuses of the jobs that ran there, `runner` when it is registered as a
  self-hosted runner of the repository, whose verdicts are the forge's own checks. The pull-request-ready gate reads the first as local statuses and the second as the required checks of GitHub; a
  `via` that is neither drops the machine. `via` is additive with a default, so it ships without a migration. The schema refuses any other key in `ci.resources`, beside `github`, `local` and
  `machines` as in `github`, in `local` (which holds nothing), in a machine, in its commitment, in a window of it and in a protected site of it. `timezone`, `maxLoadPerCore`, `protect` and `whenBusy`
  are additive with a default equal to what held before them, so they ship without a migration.
- **A label** is at most 32 letters and digits joined by one `_` or `-`, never only digits, and has no dot: a host name or an address cannot be one. `github` and `local` are reserved whatever the
  case, and two labels that differ only by case are the same label.
- **`ci.placement.prReady` is the placement of the project's own pull requests only.** A pull request from a fork of a public repository always runs on GitHub-hosted runners, whatever is recorded:
  that rule is derived from the visibility of the repository on every read and never written to the manifest. `sf ci placement --json` says where those pull requests run (`forkPullRequests`), and a
  reader that routes `pull_request` jobs takes it from there, never from `ci.placement.prReady`. Each kind of `sf ci placement --json` also carries `allowed`, the resources the constraints accept for
  it in fallback order (the machines as declared, then `github`, never `local`), which is what an executor chooses from and never leaves; it is an addition to version 1 and decides nothing about where
  a kind runs.
- **`ci.placement` is authoritative only while `sf ci placement` reports no `state` issue.** The manifest keeps the resource it was written with, so a machine that stopped being trusted, or a need
  added since, leaves a recorded resource that a constraint now refuses. The reader reports it as an issue of kind `state` and shows where the work runs instead. A reader that routes work runs
  `sf ci placement --json`, takes `kinds[].resource` and `forkPullRequests`, and refuses to route when an issue has `"kind": "state"` or a resource is `null`; the raw `jq` above is for a look at the
  manifest, not for a decision. The pull-request-ready gate of the harness reads it this way, and refuses while the reader reports that the recorded placement of the check no longer holds (a `state`
  issue about `ci.placement.prReady`; the one about a fork's pull requests is filed under `ci.placement.forkPullRequests`, and the gate never serves a fork's pull request). When the reader cannot be
  asked, the gate falls back to the local statuses only for a manifest that puts the check on this computer, and refuses otherwise.
- **Hard constraints** (`sf ci placement` names the one that moved a kind). A pull request from a fork of a public repository runs on GitHub-hosted runners only (the visibility is read from GitHub,
  and a repository that cannot be read is treated as public). A kind with `ci.needs.<kind>.secrets` set to `true` goes only to this computer, to a machine with `trusted: true`, or to GitHub when
  `ci.resources.github.trusted` is `true`; `local` always counts as trusted for secrets, and in a team it is whichever computer drives the ticket. A kind with a `platform` (and an `arch`) goes only to
  a resource that has it. **Absent means no need**: a project that declares no need is placed exactly as before, and `ci.needs` and `ci.resources.github.trusted` are written by
  `sf ci policy set-needs`, on the developer's validation, or by hand. The placement the manifest records is the one resolved with these constraints, so `ci.placement` can name a resource other than
  the policy's when a constraint moved a kind. The schema and the reader do not run the same checks here: the schema holds the shape of `ci.needs` (the four kinds, the three keys, their values), while
  the reader also reports a recorded value that is no longer what the constraints give (an issue of its own that never stops `sf ci policy set`), and a kind no resource can take, which is placed on
  none.
- **A value that does not hold.** The CLI does not run the schema when it reads the manifest: a value that does not hold is reported (`sf ci placement`, `sf workflow validate`, with its remediation)
  and read as the default of its kind, and the stricter gate stays on this computer. A block that is not an object, or a machine that does not hold, is reported whole and never half-read. A key of a
  machine that the schema does not know, and so is a key of `ci.resources`, `github`, `local`, a commitment, a window or a protected site of it, is reported by its name, never its value (it may be a
  secret): the object stays usable without it, and `sf ci policy set` writes nothing while one is reported. The schema and the reader part on purpose where draft-07 cannot say it: a resource that is
  not declared, a duplicated label (of a machine, or of a protected site of one machine), a time zone that does not exist, a window whose `from` equals its `to`, the mode `auto`, and a key that a
  later release adds to `ci`, `ci.policy` or `ci.overflow` (a key a later release needs in `ci.resources` is listed in the reader and the schema by the ticket that ships it).

## CI overflow

A project may say where its CI jobs go when the computer that drives the ticket is loaded. The manifest says **where the work may go, never whether the computer is loaded**: SaaSFoundry does not
measure load, and the executor that runs the jobs (MoltenTerm) decides when the condition holds. MoltenTerm reads this key and never writes it.

| Key                | Values                              | Default when absent | What it sets                                                                                             |
| ------------------ | ----------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `ci.overflow.to`   | `github`, or the label of a machine | no overflow         | Where the jobs may run when this computer is loaded: the repository's own runners, or a declared machine |
| `ci.overflow.when` | `loaded`                            | no overflow         | The condition: this computer is busy. The only one today                                                 |

- **Absent means nothing overflows.** Every job stays on the computer that drives the ticket. The key is optional and additive, so it ships without a migration (`manifestVersion` is unchanged).
- **The target is `github`, in lowercase, or the label of a machine that `ci.resources.machines` declares** (see "CI placement"), written as declared. A machine label has the shape the schema holds
  (at most 32 letters and digits, joined by one `_` or `-`, never only digits, and no dot, which is how an address reads). A target that names no declared machine is refused, `local` included (the
  overflow goes away from this computer): `sf ci placement` and `sf workflow validate` report it, and the jobs stay on this computer. `GitHub` is refused with "did you mean github", and a label in
  another case than declared with "did you mean" the declared one.
- **A value that does not hold.** The schema refuses a missing `to` or `when`, an unknown condition, a malformed target and any other key. The CLI does not run the schema when it reads the manifest:
  an unusable block reads as "nothing overflows", whole (never half-read), and `sf workflow validate` reports it. A key beside `to` and `when` is the one difference: the schema refuses it, and
  `sf workflow validate` ignores it. The schema cannot say that a target names a declared machine, so the reader is the only one to refuse an undeclared one.
- **Provenance, not placement.** A status published from a run on the overflow target names where it ran in its description (`ran on <where>`), and the gate of `ready-pr` prints it as its publisher
  states it, not verified. The gate does not check it against this key: that belongs to the placement-aware gate (#1417).

## Contract

- **Presence detection** — if `.saasfoundry.json` exists at the working directory root, the repo is a SaaSFoundryAI-managed project. Skills and agents may branch behavior on that alone.
- **Single source of truth** — skills must never persist duplicated values; read the manifest, do not cache in `.env` or per-skill config.
- **Fail closed on missing fields** — scripts exit with a non-zero code and a `jq` `// empty` fallback rather than silently defaulting.
- **Write in the project's language, not the conversation's** — everything an agent produces (SRS pages, tickets, code comments, commit messages) follows `language.*`, which defaults to English. The
  language the user speaks in chat is never the signal: a session held in French still yields English artefacts unless the manifest says otherwise.
