# sf workflow

Manage complexity-adaptive workflow configuration and coding-agent rules. Team and Solo are the end-to-end guarded v1 presets; Custom templates are an advanced configuration surface.

## Usage

```bash
sf workflow [subcommand] [args...]
```

## Options

| Flag                             | Description                                                                                                                                                                                                                      | Default |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `show`                           | Show current workflow configuration                                                                                                                                                                                              | -       |
| `use <template>`                 | Apply a workflow template, keeping the current board; `--project-url <url>` attaches one, `--create-board` creates a GitHub Projects one                                                                                         | -       |
| `set-working-branch <branch>`    | Set the working branch for git workflow; a PR target that followed it follows it again                                                                                                                                           | -       |
| `set-pr-target-branch <branch>`  | Set the branch pull requests target                                                                                                                                                                                              | -       |
| `set-local-ci <context...>`      | Record the commit statuses that must be green before review (the local CI gate); `--from-molten`, `--none` or `--clear` instead of a list                                                                                        | -       |
| `set-ticket-key <KEY\|--number>` | Set how tickets are written: by the keys of one project (`PROJ-12`), or by issue numbers (`#12`), the default                                                                                                                    | -       |
| `set-ai-rules`                   | Configure AI development rules                                                                                                                                                                                                   | -       |
| `validate`                       | Validate workflow configuration                                                                                                                                                                                                  | -       |
| `line list`                      | Find the release line, the working branch, the milestone lines and the streams, in the order they ship in; `--json`, `--no-network`, `--fetch`, `--timeout`                                                                      | -       |
| `line gate <freeze\|release>`    | Check that the milestone of a line holds no open ticket before its release branch is cut or released; `--ticket`, `--json`, `--timeout`                                                                                          | -       |
| `line create`                    | Cut a milestone line, a stream line or the release line on origin and protect it; `--milestone`, `--stream`, `--freeze`, `--ticket`, `--label`, `--dry-run`                                                                      | -       |
| `line sync`                      | Bring each line onto the line before it, nearest first, with its open ticket branches (rebase or merge, never the release line or the working branch); `--dry-run`, `--timeout`                                                  | -       |
| `line move <ticket> <milestone>` | Move a ticket to the line of another milestone: set the milestone and retarget its open pull request, or apply its merged work again on a new branch of an earlier line, with a new draft pull request; `--dry-run`, `--timeout` | -       |
| `line land <version\|branch>`    | Land a milestone line or a stream on the working branch: update it, open a draft landing pull request for you to merge, then retarget the pull requests into it and delete it; `--stream`, `--ticket`, `--dry-run`, `--timeout`  | -       |
| `save <template>`                | Save current config as template                                                                                                                                                                                                  | -       |
| `list`                           | List available workflow templates                                                                                                                                                                                                | -       |
| `create <template>`              | Create a new workflow template                                                                                                                                                                                                   | -       |
| `delete <template>`              | Delete a workflow template                                                                                                                                                                                                       | -       |
| `show-template <template>`       | Show a specific template                                                                                                                                                                                                         | -       |

## Examples

```bash
# Show current workflow config
sf workflow show
```

It ends with the statuses of the workflow, by name, in the order and the spelling of `workflow.statuses` (before 1.3.0 each one printed as `[object Object]`):

```text
📊 Workflow Statuses

  1. Backlog
  2. In progress
  3. AI testing
  4. In review
  5. Done
```

```bash
# Use an existing template
sf workflow use my-template
```

`sf workflow use` refuses a template whose tool has no adapter contract (today `notion` and `linear`: their adapter ships no `capabilities` command, so the workflow scripts would refuse every ticket
command). It exits `1`, says which tools can be used, and writes nothing: neither the manifest nor the workflow skill. The built-in presets (`solo`, `saasfoundry`) keep the tool of the project, so
they are refused for a manifest that already names one of these. See [the adapter contract](/workflow/github-integration#the-adapter-contract).

```bash
# Set working branch
sf workflow set-working-branch develop
```

```bash
# Require these commit statuses on a pull request head before review
sf workflow set-local-ci local-unit local-e2e
```

```bash
# Record the local-<job> statuses of the jobs .molten/project.json declares
sf workflow set-local-ci --from-molten
```

```bash
# Name tickets by the keys of the project PROJ (PROJ-12)
sf workflow set-ticket-key PROJ
```

```bash
# Go back to issue numbers (#12)
sf workflow set-ticket-key --number
```

See [Ticket keys](#ticket-keys) for what these two write.

```bash
# Find the lines of the project and the order they ship in
sf workflow line list
```

```bash
# The same, as the JSON that MoltenTerm and the guards read
sf workflow line list --json
```

```bash
# Configure AI rules
sf workflow set-ai-rules
```

```bash
# List available templates
sf workflow list
```

```bash
# Save current config as template
sf workflow save my-template
```

## Notes

The workflow system is complexity-adaptive: each ticket is tagged `bug | low | medium | complex`, which scales the ceremony (analyze depth, plan approval gates, adversarial review). See
[Workflow System](/workflow/introduction) for the full lifecycle.

Team separates functional feature testing (`Human testing`) from code review (`In review`). Solo removes the separate Human testing status. Custom templates store an ordered status list, but v1 does
not generate complete status documents or arbitrary transition guards for new names. Extend the installed skill before using one as a delivery contract.

`sf workflow validate` checks local manifest fields in v1; it does not compare the configured remote board. It also reports a line setting that does not hold (`workflow.lines.sync`, `land`, `streams`,
and the milestone and stream patterns of `workflow.branchNaming`): the CLI reads such a value as its default, and says so here. The keys and their defaults are in
[Line settings](/guide/workflow-system#line-settings). It reports `ci.overflow` the same way when it does not hold, a target that names no declared machine included: the CLI then reads it as "nothing
overflows" and every CI job stays on this computer ([statuses from a remote run](/workflow/github-integration#statuses-from-a-remote-run)). A key other than `to` and `when` is reported by its name,
never its value, and the overflow is read without it; so is a key of `ci` or of `ci.policy` that the manifest never holds. The rest of the `ci` block (`resources`, `needs`, `policy` and `placement`)
is reported in the same words as by `sf ci placement`, once, with or without a `workflow` block: a value that does not hold is read as the default of its kind ([`sf ci`](/cli/sf-ci#placement)). A kind
of work that the [hard constraints](/cli/sf-ci#constraints) leave no resource to run on, and a recorded placement that is no longer what they give, are reported there too, with what to declare or to
record again. The validation reads the platform of the computer it runs on and asks GitHub nothing. So its answer can depend on the computer: a kind that names a platform and is placed on `local`
meets that platform only on a computer that has it, and is reported on another one (a CI runner, a teammate's machine); place such a kind on GitHub or on a declared machine to get the same answer
everywhere. That the pull requests from a fork have nowhere to run is a finding of `sf ci placement` alone, which is the one that reads the visibility of the repository.

### Switching templates (`use`)

`sf workflow use solo` and `sf workflow use saasfoundry` switch a project between the built-in presets in place. The switch starts from the project's current `workflow` block and replaces only:

- `template`, `statuses` and `issueTypes`, taken from the preset;
- `validated`, reset to `false`;
- `projectUrl`, when `--project-url` or `--create-board` attaches another board, or when the tool changes. A Jira project has none: it is reached by its project key and its mapping.

Every other field the project declares survives the switch, in particular `workingBranch`, `prTargetBranch`, `releaseBranch`, `localCi.requiredStatuses`, `requireCodeReview`, `branchNaming`, `lines`
and `commitFormat`. A saved template (`sf workflow save`) also replaces the tool and the branch, review and commit conventions it recorded; it never removes a field it does not carry. Its
`branchNaming` is merged key by key: a pattern it does not carry, such as the `milestone` and `stream` patterns of a template saved before them, stays as the project has it.

A status the project already names with another case keeps the project's spelling: a board whose options read `In progress`, `AI testing` and `In review` keeps them, and so does the manifest, although
the presets spell them `In Progress`, `AI Testing` and `In Review`. Status names are compared without case everywhere: the board update matches options that way, and `update-status` lower-cases the
target before every guard and finds the board option without case, so both spellings move a ticket the same way.

Outside the manifest, a switch on a project that already has a workflow changes only the `sf-workflow` skill and the board:

- the skill's `statuses/` folder holds the documents of the new preset and nothing else. A document of the previous preset is removed when it still holds the bytes the CLI wrote (its baseline in
  `fileHashes`, or a shipped version); a document you edited is renamed `<name>.saasfoundry.old`, which the workflow CLI never reads, and the command names it. A document no preset ships, written for
  a status of your own, stays where it is;
- `SKILL.md` names the drafting documents of the preset it was installed for (`2a`–`2c` under Solo, `3a`–`3c` under Team);
- the "Workflow System" section of `AGENTS.md` is refreshed when the file has one, and never added; the PR-review listener is deposited only when the project moves to GitHub Projects;
- a project that tracks its harness in `fileHashes` gets baselines for the written files and loses those of the documents that left.

The shared copy under `.agents/skills/sf-workflow` follows with `sf agents refresh --scope shared`, which applies the same rule to every projected skill: a copy the refresh no longer writes is removed
with its baseline when it holds its recorded bytes, and kept and named in a warning on every refresh when you edited it.

### Setting up a Jira project (`use`)

On a workflow whose tool is Jira, `sf workflow use <template>` also maps the workflow to an existing Jira project. It creates and changes nothing in Jira; to have the project created, see
[below](#creating-the-jira-project-use-create-project). What the workflow can do there is in [What works on Jira today](/skills/tool-skills#what-works-on-jira-today).

1. **The project key** (`PROJ` for the tickets `PROJ-1`, `PROJ-2`). It is asked when the manifest has none.
2. **The mapping**: which Jira issue type stands for each type of the workflow, which one is for the sub-tasks, and which Jira status stands for each status. Each question lists only what the project
   holds and the workflow can use. The level, the category, the start status or an equal name can settle a proposal, which is only the entry selected in the list. For a type, the name can also be the
   one Jira gives in French ("Tâche" for `sf-task`). Where several entries fit, none is selected. The question on a type shows its description from the workflow. When the manifest already has a
   mapping of this project, you can keep it and choose only the rest.
3. **The check**: once you confirmed the whole mapping, `jira-cli.sh verify` reads the project and says whether it can carry the workflow (see
   [Checking the project](/skills/tool-skills#checking-the-project)).
4. **The write**, only when no check fails: the mapping, the project key, commitlint and the instructions, in the same files as [`set-ticket-key`](#ticket-keys). In every other case, Ctrl-C included,
   no file of the project changes.
5. **The files that follow the tool**: the Jira adapter in `.claude/skills`, and in each app of a multirepo project the adapter, the workflow skill and the workflow section of its instructions. A
   missing file is put back. A file you edited is kept, with the new version beside it in `<file>.saasfoundry.new`. The command names every file it kept and every app it could not finish, for example
   one that is not cloned here: settle it, then run the command again in the project root.

In a monorepo, the copy of the skill and of the adapter that each app holds follows too. Leaving Jira for GitHub Projects updates the same files, and a run that could not finish is finished by the
next one. The Jira adapter stays in `.claude/skills/sf-tool-jira`, and you can delete it.

On a project whose harness SaaSFoundryAI manages, the commands of the Jira adapter that only read are added to the permissions of `.claude/settings.json`; the ones that write still ask. So do
`provision`, and `normal-text`, which prints the file it is given.

| Option                | Effect                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `--pr-listener`       | Installs [the job that follows pull requests](#the-job-that-follows-pull-requests), and asks nothing about it.               |
| `--project-key <KEY>` | The key of the Jira project. It replaces the one of the manifest, and the mapping of the former project is then left aside.  |
| `--mapping <file>`    | A JSON file that holds the `workflow.jira` block: `statuses`, `types` and `subtaskType`. Nothing is asked about the mapping. |

Without a terminal, the command asks nothing. It uses `--mapping`, or the mapping of the manifest when it covers the new template. Otherwise it prints the block with what it can propose on stdout, the
choices for each empty id and the command to run on stderr, and writes nothing. A coding agent shows them to the developer, who confirms every id.

The command exits `0` when the workflow is applied, `2` when something is missing, refused or not confirmed or when a check fails, and `1` when Jira could not be checked (no credentials, a refused
token, no network) or when the options are wrong. It also exits `1` when step 5 failed: the mapping is written by then, and the output names what is left. An app folder that is itself a link leaves
`0`, as an absent one does, since it belongs to another checkout; a link inside an app is a failure. `--project-url` and `--create-board` are refused for Jira, and the options above for any other
tool.

The command never asks for the Jira site, the email or the token, and writes none of them. The adapter reads them from the environment, the OS keychain, the entry of `sf tools add atlassian` or an
ignored `.env`: see [Connecting to Jira](/skills/tool-skills#connecting-to-jira).

### The job that follows pull requests

Once a workflow on Jira is written, the command asks, on a terminal, whether pull requests should move the tickets by themselves. The answer is No unless you type yes: the job needs a Jira token in
the secrets of GitHub, which anybody who can push a branch can read. Read [Pull requests that move tickets](/skills/tool-skills#pull-requests-that-move-tickets) before you answer; it says which token
to take and what to turn off in Jira.

The job is `.github/workflows/pr-review-sync.yml`, in each repository of the project:

| The file today                         | You answer Yes, or give `--pr-listener`                | You answer No                        | No terminal, no option                  |
| -------------------------------------- | ------------------------------------------------------ | ------------------------------------ | --------------------------------------- |
| None                                   | Written                                                | Nothing                              | Nothing: one line names `--pr-listener` |
| The one of GitHub Projects, as shipped | Replaced by the one of Jira                            | Removed, since it would fail on Jira | Kept, with a warning                    |
| One you edited                         | Kept, with the one of Jira in `<file>.saasfoundry.new` | Kept, with a warning                 | Kept, with a warning                    |
| The one of Jira                        | Kept. The question is not put again                    |                                      | Kept                                    |

A No is recorded nowhere, so the next run asks again. Ctrl-D is a No, and Ctrl-C stops at the question: the workflow is applied in both cases. When the job was asked for and a repository of the
project did not get it, the command names it and exits `1`. An app that is absent, or a link, is named too and leaves `0`. A coding agent passes `--pr-listener` only when the developer said yes.

Back on GitHub Projects, a repository gets the job of GitHub Projects in place of the one of Jira, under the same rules, and nothing is asked. A project already on GitHub Projects that deleted its job
does not get it back. `sf new` on a Jira workflow installs no job and does not ask: run `sf workflow use <template> --pr-listener` in the project.

### Creating the Jira project (`use --create-project`)

With `--create-project`, the command creates the Jira project first: a team-managed Kanban project with the statuses of the Solo or the team preset, one workflow in which each status can be reached
from any other, and Releases turned on. It then writes the mapping by itself, and checks the project with `verify`.

```bash
sf tools add atlassian my-admin   # the account that administers Jira, for the setup only
sf workflow use solo --create-project --project-key PROJ --project-name "My project" --account my-admin
```

| Option                      | Effect                                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project-key <KEY>`       | The key of the new project: 2 to 10 capital letters and digits. Without it, the key of the manifest when no project is mapped to it, else a question. |
| `--project-name <name>`     | Its name, 80 characters at most. Asked when it is missing.                                                                                            |
| `--account <setup account>` | The label of the account that administers Jira. Asked when it is missing. It must be another one than the daily account, `skillsAccounts.jira`.       |
| `--dry-run`                 | Prints every call a creation would send, and creates nothing.                                                                                         |

On a terminal, `sf workflow use <template>` with no key and no option asks whether to map a project that exists or to create one.

**Only you create a project.** The command shows what it will create, then asks you to type its key: anything else cancels. If the project already uses a Jira project or a GitHub board, it says which
one stays behind. Without a terminal, for a coding agent, a script or a pipe, it prints the plan and the command to type, and exits `2`. No option answers for you, and the
[guard hook](./sf-agents.md#the-creation-of-a-jira-project) refuses the command to an agent.

**Two accounts.** The setup account is used for the creation and nothing else, and its label is written in no file. The project then runs with the daily account. The command warns you when both hold
the same token. See [What a creation needs](/skills/tool-skills#what-a-creation-needs).

**What stays to do by hand**, listed at the end:

- the columns of the board, in the order given: Atlassian has no public call that writes them;
- a type for spikes, if you want one. Add it in Jira, then run `sf workflow use <template> --project-key <KEY>` and choose it for `sf-spike`;
- who can see the project: a new one is open to everybody on the Jira site.

The types are found by their level and their English name. When Jira gives them in another language, the command asks which one stands for the others, for example for `sf-task`. In French, it proposes
the type in the question, and you confirm it.

**When it does not end well**, the message says what is in Jira:

| What happened                                          | What the command did                                                                      | What to do                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Something was refused before the creation              | Created nothing: the project files, both accounts, the key and the name are checked first | Fix what is named                                                                                                 |
| The workflow could not be built                        | Moved its project to the trash of Jira, where it stays 60 days                            | Fix the cause, then take another key, or delete the project for good in the trash first: the key is held          |
| It holds a ticket, or you pressed Ctrl-C               | Left the project                                                                          | Look at it in Jira, then map it or delete it                                                                      |
| Jira did not answer                                    | Does not know whether there is one                                                        | Look for the key in Jira before anything else                                                                     |
| The project is there, and the manifest was not written | Named the project                                                                         | `sf workflow use <template> --project-key <KEY>`. Running the creation again finds the project and makes no other |
| `verify` failed                                        | Kept the project and its mapping                                                          | Fix what is named, then run `verify` again                                                                        |

It exits `0` when the project is created, recorded and checked, or when `--dry-run` found nothing to refuse, `2` for a refusal, another answer than the key, no terminal or a failed check, and `1` for
everything else.

### Local CI gate (`set-local-ci`)

With GitHub Projects, a pull request opened for review (`create-pr` without `--draft`), marked ready (`ready-pr`) or moved to Human testing needs the check the placement runs green on its exact head
commit: where it runs is `ci.placement.prReady` (`sf ci placement`), and the gate follows it. Placed on this computer, or on a machine an executor drives, the check is the project's local CI statuses;
placed on GitHub, or on a machine registered as a self-hosted runner, it is the required status checks of the base branch (see
[The pull-request-ready gate](/workflow/github-integration#the-pull-request-ready-gate), and `sf workflow show` prints the gate that applies, labelled `Pull-request-ready gate:` when it reads GitHub).
The statuses come from one of three sources, in this order, and `sf workflow show` and `sf status` print which one applies:

1. **The manifest**: `workflow.localCi.requiredStatuses`. It always wins. `set-local-ci <context...>` records an explicit list (no blank, no duplicate).
2. **A Molten pipeline**: with the key absent, `.molten/project.json` declares at least one job in `ci.jobs` and `"ci": { "statuses": "github" }`. Each job `<name>` publishes the status `local-<name>`
   and every one is required. The list is derived on every run, so a job added to the pipeline is required at once.
3. **Neither**: the status `AI testing / Local CI`, which the agent publishes with `workflow-cli.sh ai-status <ticket> "Local CI" success` once the project's own suite is green.

| Command                      | Effect                                                                                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set-local-ci <context...>`  | Records the list. The manifest then wins over the other two sources.                                                                                                          |
| `set-local-ci --from-molten` | Records the `local-<job>` list of `.molten/project.json`. Refused when the file is missing, malformed, declares no job or does not publish to GitHub. The list is **pinned**. |
| `set-local-ci --none`        | Records an empty list: a deliberate "this project has no local CI". The gate prints a notice and checks nothing.                                                              |
| `set-local-ci --clear`       | Removes `workflow.localCi`: the gate derives its list again (source 2, then 3).                                                                                               |

A recorded list is pinned: a job added to `.molten/project.json` afterwards is not required until you record the list again (`--from-molten`), or `--clear` it to follow the pipeline. While a pipeline
that publishes to GitHub runs a job whose `local-<job>` status the list leaves out, `sf status` and `sf workflow show` end the local CI gate line with a warning naming those statuses. The command
writes a field that already exists in the manifest: there is no manifest migration. Commit the change with your branch. The gate applies wherever the code is on GitHub, whatever tool holds the
tickets; elsewhere the command says that nothing applies it.

### Ticket keys

`sf workflow set-ticket-key` sets how the tickets of the project are written. A project without the field uses issue numbers, and nothing changes for it.

|             | Issue numbers (default)    | Keys (`set-ticket-key PROJ`)               |
| ----------- | -------------------------- | ------------------------------------------ |
| Branch      | `feature/12-login`         | `feature/PROJ-12-login`                    |
| Commit      | `feat(#12): add the login` | `feat(PROJ-12): add the login`             |
| In the body | `Resolves #12`             | `Resolves PROJ-12`                         |
| Manifest    | no `workflow.ticketKey`    | `{ "style": "key", "projectKey": "PROJ" }` |

A repository has one project key, in capitals: a letter, then letters, digits or `_`. Keys are refused with `github-projects`, whose tickets are GitHub issues. A Jira project needs one, and
[`sf workflow use`](#setting-up-a-jira-project-use) asks for it. A project whose `workflow.tool` is `none` can use keys too: its hooks check the branches and the commits.

The command changes these together, or nothing at all:

- `workflow.ticketKey` and `workflow.commitFormat.pattern` in the manifest, and in the manifests of the apps of a multirepo project;
- the commitlint configuration that the CLI generated. With keys it also refuses a `#` in a commit header, except the `(#45)` GitHub adds to a squashed commit;
- the sentences the CLI wrote in `AGENTS.md` and `README.md` about the commit format, and the project key in the workflow section when `workflow.tool` is `jira`;
- the branch guard, `.husky/workflow-branch-guard.mjs`, when it was generated by an earlier version.

A generated file you edited is kept, and the new version is put beside it as `<file>.saasfoundry.new`. A file the CLI did not generate, or reaches through a link, is not written: the command names it
and says what to change. Finish the open work first: a branch or a pull request named after a ticket written the other way is no longer matched. In a multirepo project, run the command in the project
root.

An app of a multirepo project keeps a tool and a board of its own, unless its tool refuses keys or the root is on Jira: it then takes those of the root, and the command names what the app loses.

If a run is cut short, or the field was set by hand, run the command again with either style: it compares the files with that style and finishes the change.

`sf workflow use` with a GitHub Projects template puts a project with keys back to issue numbers, in the same files. Any other template keeps the key.

| Exit code | Meaning                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The project is as asked (changed now, or already). The command names each file that is left to you                                                                                                                                 |
| `2`       | Refused, and nothing was written: a value that is no project key, keys with GitHub Projects, no workflow, a manifest it cannot read, a `.saasfoundry.new` that is a link or that someone changed, or an app of a multirepo project |
| `1`       | A step failed, and every file was put back as it was. If one could not be, or the final check of the manifest failed, the message says so                                                                                          |

### Finding the lines (`line list`)

```bash
sf workflow line list [--json] [--no-network] [--fetch] [--timeout <s>]
```

| Option         | Effect                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--json`       | Print the report as JSON (`schemaVersion` 1, `schemas/lines.schema.json`) instead of a table                                                                             |
| `--no-network` | Do not ask the ticket tool for the milestones: the lines are deduced from the branch names, ordered by version, and none is confirmed                                    |
| `--fetch`      | Run `git fetch --prune origin` first, to see the branches others pushed. Never done otherwise. Refused together with `--no-network`                                      |
| `--timeout`    | Seconds each call to the ticket tool may take, a whole number from 1 to 600 (default 15). A call that is not done is reported as `failed` with a warning, not waited for |

The command reads the branches of the repository (this clone and `origin`) and the milestones through the ticket tool of the project (`workflow-cli.sh milestone list --state open --json`, then
`--state closed` only when a branch names a version that has no open milestone). It changes nothing. A ticket tool with no milestone list leaves the lines deduced from the branch names, as
`--no-network` does, and the report says so. MoltenTerm polls with `--no-network` and confirms with the network on demand, so that a slow or unreachable ticket tool never holds a poll. The table
prints every branch, title and message with its control characters replaced by `?`. The JSON also counts how far each line is from the line before it, by content (`ahead` and `behind`, from the
history of this clone, so `--no-network` has them too); the table leaves the counts to [`sf status`](./sf-status.md#lines).

| Exit code | Meaning                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The lines were resolved, warnings included                                                                                 |
| `2`       | The report holds an `error` issue (two release lines, two milestones of one version…). The report is still printed in full |
| `1`       | The lines could not be read (not a git repository), or the command was misused. Nothing is printed on stdout               |

The rules, the fields of the report, every issue code and what to do about it are in [Finding the lines](/guide/workflow-system#finding-the-lines).

The workflow CLI reads this report to branch a ticket from its line and to open its pull request against it (`workflow-cli.sh base-branch <ticket>`, and `create-pr`). What it decides and when it
refuses are in [Branching a ticket from its line](/guide/workflow-system#branching-a-ticket-from-its-line).

**On Jira**, the `line` commands work as on GitHub Projects. A milestone is a version of the Jira project: its release date is the due date, and it is closed once it is released or archived. A ticket
is written as its key (`PROJ-12`). The branches and the pull requests stay on GitHub. Before a release, read what [the search of Jira can miss](/skills/tool-skills#reading-the-releases).

### The milestone gate (`line gate`)

```bash
sf workflow line gate <freeze|release> [<version|branch>] [--ticket <id>] [--json] [--timeout <s>]
```

Before the release branch of a version is cut (`freeze`) or released (`release`), check that the milestone of its line holds no open ticket. It asks the ticket tool for the open milestones, then for
the open tickets of the one milestone titled for the version (`workflow-cli.sh milestone list --state open --json`, then `milestone open-tickets <title> --json`). It changes nothing.

| Option          | Effect                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<version>`     | `freeze`: the version to freeze, `1.6.0` or `v1.6.0`. The active milestone of the working branch when absent                                      |
| `<branch>`      | `release`: the release branch (`rc-1.6.0`). The release line when absent                                                                          |
| `--ticket <id>` | The release ticket: it is open while its line is released, so neither it nor the tickets that hold it (its Epic, up the parent chain) are counted |
| `--json`        | Print the verdict as JSON (`schemaVersion` 1, `schemas/line-gate.schema.json`) instead of text                                                    |
| `--timeout`     | Seconds each call to the ticket tool may take, a whole number from 1 to 600 (default 15). A call that is not done is reported, not waited for     |

| Exit code | Meaning                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`       | It may go ahead: the milestone is clear, or the line is tied to no milestone (also a ticket tool with no milestones)                                   |
| `2`       | It is refused: the milestone holds open tickets (each listed, with three ways out: move, cancel or finish it), or two open milestones have the version |
| `1`       | The gate could not tell (the verdict is printed, and not knowing refuses), or the command was misused. A misuse prints nothing on stdout               |

`workflow-cli.sh ready-pr <ticket>` runs the `release` gate itself before it marks a release pull request ready, and `line create --freeze` runs the `freeze` gate itself before it cuts the release
branch. The rules, the reasons, the fields of the verdict and what is not gated are in [The milestone gate](/guide/workflow-system#the-milestone-gate).

### Creating a line (`line create`)

```bash
sf workflow line create --milestone <version> [--dry-run] [--timeout <s>]
sf workflow line create --stream <name> [--label <label>] [--dry-run] [--timeout <s>]
sf workflow line create --freeze [<version>] [--ticket <id>] [--dry-run] [--timeout <s>]
```

Cut one line on origin from what origin has, protect it, and for a stream make its label and declare it. It prints its plan before it changes anything, and `--dry-run` stops there.

| Option            | Effect                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--milestone <v>` | Cut `milestone/<version>` from the line before it in release order, else from the working branch. The version needs an open milestone, and must come after the active one |
| `--stream <name>` | Cut `stream/<name>` from the working branch, make its label in the ticket tool and add it to `workflow.lines.streams` of this checkout, without committing it             |
| `--freeze [<v>]`  | Cut `rc-<version>` from the working branch, only once the milestone gate passes. The active milestone of the working branch when no version is given                      |
| `--ticket <id>`   | `--freeze`: the release ticket, which the gate leaves out as it leaves out what holds it                                                                                  |
| `--label <label>` | `--stream`: the label its tickets carry (default `stream:<name>`)                                                                                                         |
| `--dry-run`       | Read everything and print the plan; nothing is pushed, protected, labelled or written                                                                                     |
| `--timeout`       | Seconds each call to the ticket tool may take, a whole number from 1 to 600 (default 15)                                                                                  |

| Exit code | Meaning                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The line exists on origin with the protection it needs (or this was a dry run)                                                                                                  |
| `2`       | A rule refused it and nothing was changed (version out of order, line already there, milestone missing, gate refused)                                                           |
| `1`       | Misuse, or it could not tell, or a step failed: the report lists what is in place, the command an administrator runs for the protection, and the same command finishes the rest |

The command asks before it runs in Claude Code, and the guard hook refuses a delegated agent every form but `--dry-run`. The plan, the protection it writes (rulesets `SaaSFoundry lines: release` and
`SaaSFoundry lines: milestone and stream`), the stream's label and manifest entry and what a rerun does are in [Creating a line](/guide/workflow-system#creating-a-line).

### Keeping the lines current (`line sync`)

```bash
sf workflow line sync [--dry-run] [--timeout <s>]
```

Bring each line onto the line before it, nearest first (the working branch, milestone +1, milestone +2, the streams), with the open ticket branches that follow a rebased line. `workflow.lines.sync`
chooses how: `rebase` (default) replays the line with `git rebase --update-refs` and pushes it with an explicit `--force-with-lease`, `merge` merges the line before into it and pushes a fast-forward
under the same lease. The release line and the working branch are never written. It prints its plan before it acts, and `--dry-run` stops there. The commits it replays are not signed.

| Option      | Effect                                                                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run` | Read everything and print the plan; nothing is rebased, merged or pushed                                                                                                                                                                                   |
| `--timeout` | Seconds each call to the ticket tool, to the list of the open pull requests and to the GitHub API may take, a whole number from 1 to 600 (default 15; the GitHub API gets 30 at least). It does not bound git: a fetch and a push have bounds of their own |

| Exit code | Meaning                                                                                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`       | Every line is on the line before it (synced now, or already), or this was a dry run that can go ahead                                                                                                                                      |
| `2`       | A rule refused it, a conflict stopped the cascade at one line (what was pushed before it stays, and a rerun goes on from there), or a ticket branch conflicted and was left for you (the line and the others were pushed)                  |
| `1`       | Misuse, or it could not tell (milestones, open pull requests, the default branch of origin, a shallow clone, git older than 2.38 in rebase mode), or a step failed (a push refused, a lease lost): a rerun continues from what is in place |

The command asks before it runs in Claude Code, and the guard hook refuses a delegated agent every form but `--dry-run`. The work is done in a scratch repository, so this checkout and its local
branches are never touched. What is never pushed to, how a conflict is reported and what the other clones do afterwards are in
[Keeping the lines current](/guide/workflow-system#keeping-the-lines-current).

### Moving a ticket to another line (`line move`)

```bash
sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]
```

Move a ticket to the line of another milestone, with its work. `<ticket>` is the number of the issue, or its key on Jira (`PROJ-12`), `<milestone>` the version of an open milestone (`1.8.0` or
`v1.8.0`). An open pull request is retargeted to the line of the milestone, its base read back from the forge, when the pull request there shows the commits of the ticket only. Work that was merged as
one squash commit on a later line is cherry-picked onto a new branch of the earlier one, with a new draft pull request; the ticket goes back to AI testing if it was closed or Done. Work that would
ship earlier than its milestone says is refused. It prints its plan before it acts, and `--dry-run` stops there. The command never rewrites a branch: a rebase that a move needs is printed for you to
run.

| Option      | Effect                                                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run` | Read everything and print the plan; nothing is retargeted, pushed, opened or written (the cherry-pick is tried in a scratch repository and thrown away)      |
| `--timeout` | Seconds each call to the ticket tool may take, a whole number from 1 to 600 (default 15). It does not bound git: a fetch and a push have bounds of their own |

| Exit code | Meaning                                                                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The ticket is in the milestone and its work is on its way to the line (moved now, or already), or this was a dry run that can go ahead                                     |
| `2`       | A rule refused it and nothing was changed (including a cherry-pick that conflicts, which is found before anything is pushed)                                               |
| `1`       | Misuse, or it could not tell (and nothing was changed), or a step failed after another succeeded: the report says what is in place, and the same command finishes the rest |

The command asks before it runs in Claude Code, and the guard hook refuses a delegated agent every form but `--dry-run`. What it does for each place the work can be, the refusals, and how a rerun
finishes the rest are in [Moving a ticket to another line](/guide/workflow-system#moving-a-ticket-to-another-line).

### Landing a line (`line land`)

```bash
sf workflow line land <version|branch> [--ticket <id>] [--dry-run] [--timeout <s>]
sf workflow line land --stream <name> [--ticket <id>] [--dry-run] [--timeout <s>]
```

Land a milestone line, or a stream, on the working branch. `<version>` is `1.7.0`, `v1.7.0` or the branch itself (`milestone/1.7.0`). The command **never merges**: the working branch is protected by a
pull request. The first run updates the line on the working branch (a rebase, or a merge when `workflow.lines.sync` is `merge`), pushes it with a lease, opens a **draft** landing pull request and
stops, naming the `gh pr merge` command that `workflow.lines.land` asks for. After you merge it, the same command retargets the pull requests that still go into the line to the working branch and
deletes the line. A milestone line is refused while a milestone before it is open or a release line is open; a stream is refused while a milestone it owns is open. These rules apply to the first run:
once the landing is merged, a release line cut or a milestone closed since does not stop the second run. A line whose patches are all on the working branch with no merged pull request is not deleted:
the landing pull request is opened, and you merge or close it. Right before it retargets, the command asks origin where the line is now, and a line that moved since it was checked stops the run.

| Option      | Effect                                                                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--stream`  | Land the stream of that name instead of a version, outside the release order                                                                                                                                        |
| `--ticket`  | Name a ticket in the title of the landing pull request (`chore(#<id>): land ...`); none is required                                                                                                                 |
| `--dry-run` | Read everything and print the plan; nothing is rebased, pushed, opened, retargeted or deleted                                                                                                                       |
| `--timeout` | Seconds each call to the ticket tool and to the GitHub API may take, a whole number from 1 to 600 (default 15; the GitHub API gets 30 at least). It does not bound git: a fetch and a push have bounds of their own |

| Exit code | Meaning                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`       | The landing pull request is open and waits for your merge, or the line landed and is deleted (or was), or this was a dry run that can go ahead                                                                           |
| `2`       | A rule refused it and nothing was changed (a milestone before it is open, a release line is open, the release is not merged back, a rule of the forge refuses the push or the deletion, the line grew after its merge)   |
| `1`       | Misuse, or it could not tell (the forge, the milestones, the history), or the final update conflicts, or a step failed after another succeeded: the report says what is in place, and the same command finishes the rest |

The command asks before it runs in Claude Code, and the guard hook refuses a delegated agent every form but `--dry-run`. The refusals, how the line reaches the working branch, what is pushed and how,
and what the review and merge checks do with a landing pull request are in [Landing a line](/guide/workflow-system#landing-a-line).

## See Also

- [CLI Commands](/cli/sf-new)
- [Getting Started](/getting-started/quick-start)
