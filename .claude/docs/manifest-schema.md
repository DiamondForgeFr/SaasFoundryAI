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

# Line settings — absent means the default shown (see "Line settings" below)
jq -r '.workflow.lines.sync // "rebase"'                      .saasfoundry.json  # rebase | merge: how a line is updated on the line before it
jq -r '.workflow.lines.land // "merge"'                       .saasfoundry.json  # merge | rebase: how a milestone line lands on the working branch
jq -c '.workflow.lines.streams // []'                         .saasfoundry.json  # [{ "name", "label", "milestones"? }]
jq -r '.workflow.branchNaming.milestone // "milestone/{version}"' .saasfoundry.json  # branch of a milestone line
jq -r '.workflow.branchNaming.stream // "stream/{name}"'      .saasfoundry.json  # branch of a stream line

# CI overflow — absent means nothing overflows (see "CI overflow" below)
jq -c '.ci.overflow // null'                                  .saasfoundry.json  # { "to": "github", "when": "loaded" }: where the jobs may go when this computer is loaded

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

| Skill                     | Field                           | Purpose                                                                                                                                                                                                                                     |
| ------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sf-workflow`             | `workflow.tool`                 | Routes CLI calls to the right tool adapter                                                                                                                                                                                                  |
| `sf-workflow`             | `workflow.workingBranch`        | Default branch for `git checkout -b feature/...`                                                                                                                                                                                            |
| `sf-workflow`             | `workflow.prTargetBranch`       | Default PR target                                                                                                                                                                                                                           |
| `sf-workflow`             | `workflow.branchNaming.feature` | Pattern for feature branches                                                                                                                                                                                                                |
| `sf-workflow`             | `workflow.commitFormat.pattern` | Enforced by commitlint hook                                                                                                                                                                                                                 |
| `sf-tool-github-projects` | `workflow.projectUrl`           | GitHub Projects V2 URL (org or user)                                                                                                                                                                                                        |
| `sf-tool-github-projects` | `workflow.workingBranch`        | Used by `create-pr` to target the right base                                                                                                                                                                                                |
| `sf-tool-github-projects` | `workflow.statuses`             | Status options declared on the board                                                                                                                                                                                                        |
| `sf-tool-github-projects` | `workflow.issueTypes`           | Native GitHub Issue Type chips (sf-epic/sf-story/sf-task/sf-issue) — org-level. The `sf-` prefix avoids collisions with vanilla Epic/Story/Task types defined elsewhere in the org and sidesteps the GitHub-reserved singular `Issue` name. |
| `sf-tool-github-projects` | `tools.srs.backend`             | Enables SRS gating on `create-subtask` (Rule 8)                                                                                                                                                                                             |
| `sf-srs`                  | `tools.srs.backend`             | Resolves which `SrsAdapter` to instantiate                                                                                                                                                                                                  |
| `sf-srs`                  | `tools.srs.rootPage.id`         | Default root container for drafters / eval                                                                                                                                                                                                  |
| `sf-srs`                  | `tools.srs.enabled`             | Gates the conversational eval hook                                                                                                                                                                                                          |
| `sf-srs`                  | `tools.srs.scan.exclude`        | Extra exclusion patterns on top of `.gitignore` + `.srsignore`                                                                                                                                                                              |
| `sf-srs`                  | `language.srs`                  | Language of the SRS pages it writes — absent means `en`                                                                                                                                                                                     |
| `sf-workflow`             | `language.tickets`              | Language of ticket bodies and comments — absent means `en`                                                                                                                                                                                  |
| `sf-workflow`             | `language.codeComments`         | Language of code comments and commit messages — absent means `en`                                                                                                                                                                           |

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
      { "name": "sf-issue", "description": "Defect or unexpected behavior to investigate and fix", "color": "RED" }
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
  // Where the CI jobs may run when this computer is loaded (#1456). Optional: absent means nothing overflows. See "CI overflow".
  "ci": { "overflow": { "to": "github", "when": "loaded" } }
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

## CI overflow

A project may say where its CI jobs go when the computer that drives the ticket is loaded. The manifest says **where the work may go, never whether the computer is loaded**: SaaSFoundry does not
measure load, and the executor that runs the jobs (MoltenTerm) decides when the condition holds. MoltenTerm reads this key and never writes it.

| Key                | Values                              | Default when absent | What it sets                                                                                             |
| ------------------ | ----------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `ci.overflow.to`   | `github`, or the label of a machine | no overflow         | Where the jobs may run when this computer is loaded: the repository's own runners, or a declared machine |
| `ci.overflow.when` | `loaded`                            | no overflow         | The condition: this computer is busy. The only one today                                                 |

- **Absent means nothing overflows.** Every job stays on the computer that drives the ticket. The key is optional and additive, so it ships without a migration (`manifestVersion` is unchanged).
- **Until `ci.resources` declares machines (#1415), the only target accepted is `github`, in lowercase.** A machine label has the shape the schema holds (at most 32 letters and digits, joined by one
  `.`, `_` or `-`, never only digits and dots, which is how an address reads), but no machine is declared yet, so the CLI refuses it: `sf workflow validate` reports it, and the jobs stay on this
  computer. `GitHub` is refused with "did you mean github".
- **A value that does not hold.** The schema refuses a missing `to` or `when`, an unknown condition, a malformed target and any other key. The CLI does not run the schema when it reads the manifest:
  an unusable block reads as "nothing overflows", whole (never half-read), and `sf workflow validate` reports it. A key beside `to` and `when` is the one difference: the schema refuses it, and
  `sf workflow validate` ignores it.
- **Provenance, not placement.** A status published from a run on the overflow target names where it ran in its description (`ran on <where>`), and the gate of `ready-pr` prints it as its publisher
  states it, not verified. The gate does not check it against this key: that belongs to the placement-aware gate (#1417).

## Contract

- **Presence detection** — if `.saasfoundry.json` exists at the working directory root, the repo is a SaaSFoundryAI-managed project. Skills and agents may branch behavior on that alone.
- **Single source of truth** — skills must never persist duplicated values; read the manifest, do not cache in `.env` or per-skill config.
- **Fail closed on missing fields** — scripts exit with a non-zero code and a `jq` `// empty` fallback rather than silently defaulting.
- **Write in the project's language, not the conversation's** — everything an agent produces (SRS pages, tickets, code comments, commit messages) follows `language.*`, which defaults to English. The
  language the user speaks in chat is never the signal: a session held in French still yields English artefacts unless the manifest says otherwise.
